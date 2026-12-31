import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { sandboxListQuery, sandboxStatusWhere } from "@/lib/sandbox-listing.js";
import {
	fetchSandboxGuards,
	getSandboxAuthToken,
} from "@/lib/sandbox-service-client.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, ProjectStatus } from "@meetploy/db";
import {
	BUILD_SANDBOX_PREFIX,
	createSandboxToken,
	isPlatformSandboxId,
	SANDBOX_GUARDS,
	SANDBOX_MACHINE_TYPES,
} from "@meetploy/shared";
import { requestSandbox } from "@meetploy/tools/sandbox-control";

import type { ServerTypes } from "@/vars.js";
import type { SandboxDeletion } from "@meetploy/shared";

export const sandboxOperationRoutes = new OpenAPIHono<ServerTypes>();
sandboxOperationRoutes.use("*", bodyLimit({ maxSize: 2 * 1024 * 1024 }));
const id = z
	.string()
	.min(1)
	.max(256)
	.refine((value) => !value.includes("\0"));
const params = z.object({ projectId: id, sandboxId: id });
const owner = z
	.object({ organizationId: id, confirmation: id, sandboxConfirmation: id })
	.strict();
const command = z.string().min(1).max(65536);
const processId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const cwd = z
	.string()
	.min(1)
	.max(1024)
	.refine((value) => !value.includes("\0"));
const start = owner
	.extend({ machineType: z.enum(SANDBOX_MACHINE_TYPES).optional() })
	.strict();
const requireRunning = z.literal(true).optional().openapi({
	description:
		"Run only if the sandbox is running. Otherwise nothing is started or sent and the answer is 409",
});
const schemas = {
	launch: start,
	resume: start
		.extend({
			resumeOnly: z.literal(true).optional().openapi({
				description:
					"Go on with the existing machine in its own size, or fail. Never creates one. Not together with `machineType`",
			}),
		})
		.strict(),
	stop: owner,
	destroy: owner
		.extend({
			cleanupConfirmation: z.literal("DELETE"),
			confirmErasure: z.literal(true).optional().openapi({
				description:
					"Wait up to 25 seconds for the provider to report the erase as completed, and answer `erased` then",
			}),
		})
		.strict(),
	info: owner,
	exec: owner
		.extend({
			command,
			cwd: cwd.optional(),
			timeoutMs: z.number().int().min(1).max(30000).default(30000),
			revealOutput: z.boolean().default(false),
			requireRunning,
		})
		.strict(),
	"files-write": owner
		.extend({ path: cwd, content: z.string().max(1024 * 1024), requireRunning })
		.strict(),
	"process-start": owner
		.extend({ processId, command, cwd: cwd.optional(), requireRunning })
		.strict(),
	"process-get": owner.extend({ processId }).strict(),
	"process-kill": owner.extend({ processId, requireRunning }).strict(),
	"process-logs": owner
		.extend({
			processId,
			revealOutput: z.literal(true),
			offset: z.number().int().min(0).default(0),
			maxBytes: z.number().int().min(1).max(65536).default(65536),
		})
		.strict(),
};
type Action = keyof typeof schemas;
const deletion = z.enum([
	"accepted",
	"refused",
	"none",
] satisfies SandboxDeletion[]);
const message = {
	description:
		"Authorization, scope, validation or provider failure; never raw command/file/provider output",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};
const output = {
	description:
		"Whitelisted operator metadata; sensitive output requires explicit opt-in",
	content: {
		"application/json": {
			schema: z
				.object({
					ok: z.boolean().optional(),
					action: z.string().optional(),
					sandboxes: z
						.array(
							z.object({
								id: z.string(),
								externalId: z.string(),
								status: z.string(),
								destroyedReason: z.string().nullable(),
								createdAt: z.string(),
								lastActiveAt: z.string(),
							}),
						)
						.optional(),
					sandbox: z
						.object({
							id: z.string().nullable(),
							externalId: z.string(),
							status: z.string().nullable(),
						})
						.optional(),
					process: z
						.object({
							id: z.string(),
							pid: z.number().nullable(),
							status: z.string(),
							exitCode: z.number().nullable(),
							startedAt: z.string().nullable(),
						})
						.nullable()
						.optional(),
					exitCode: z.number().optional(),
					success: z.boolean().optional(),
					truncated: z.boolean().optional(),
					stdout: z.string().optional(),
					stderr: z.string().optional(),
					path: z.string().optional(),
					bytes: z.number().optional(),
					chunk: z.string().optional(),
					nextOffset: z.number().optional(),
					encoding: z.string().optional(),
					deletion: deletion.optional().openapi({
						description:
							"Of destroy: `accepted` (the provider took the deletion and erases in the background), `refused` (the machine is stopped, but the provider refused to delete it; Ploy keeps trying) or `none` (nothing to delete). Absent if not known",
					}),
					erased: z.literal(true).optional().openapi({
						description:
							"Of destroy with `confirmErasure`: the provider reported this erase as completed. Absent means not confirmed, never that it failed",
					}),
				})
				.strict(),
		},
	},
};
const responses = {
	200: output,
	400: message,
	401: message,
	403: message,
	404: message,
	409: message,
	413: message,
	429: message,
	502: message,
	503: message,
};

async function authorize(
	userId: string | undefined,
	projectId: string,
	organizationId: string,
) {
	if (!userId) {
		throw new HTTPException(401, {
			message: "Platform operator authentication required",
		});
	}
	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId,
			status: { ne: ProjectStatus.DELETED },
		},
		columns: { id: true, organizationId: true },
	});
	if (!project) {
		throw new HTTPException(404, {
			message: "Project not found in organization",
		});
	}
	await assertOrganizationManager(userId, project.organizationId);
	return project;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
function processView(value: unknown) {
	if (value === null || value === undefined) {
		return null;
	}
	const item = record(value);
	if (
		typeof item.id !== "string" ||
		!["running", "completed", "failed", "unknown"].includes(String(item.status))
	) {
		throw new HTTPException(502, {
			message: "Invalid sandbox process metadata",
		});
	}
	return {
		id: item.id,
		pid: typeof item.pid === "number" ? item.pid : null,
		status: String(item.status),
		exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
		startedAt: typeof item.startedAt === "string" ? item.startedAt : null,
	};
}

/** What a guarded call answers if its condition did not hold; nothing was done then. */
const GUARD_REFUSALS: Record<string, string> = {
	not_running: "Sandbox is not running; nothing was started or sent",
	not_resumable: "Sandbox has no machine to resume; none was created",
	guard_unsupported:
		"This sandbox provider cannot honor the condition; nothing was done",
};

async function guardRefusal(response: Response): Promise<string | undefined> {
	if (response.status !== 409) {
		return undefined;
	}
	const { code } = record(await response.json().catch(() => null));
	return typeof code === "string" && Object.hasOwn(GUARD_REFUSALS, code)
		? GUARD_REFUSALS[code]
		: undefined;
}

async function relay(
	action: Action,
	scope: {
		organizationId: string;
		projectId: string;
		bindingName: string;
		externalId: string;
	},
	input: Record<string, unknown>,
) {
	// The sandbox service ignores a size it cannot apply for a caller with the
	// static token, but refuses it for one that acts as the project.
	let token =
		input.machineType === undefined ? getSandboxAuthToken() : undefined;
	if ((action === "process-get" || action === "process-logs") && !token) {
		throw new HTTPException(503, {
			message:
				"Read-only bounded process inspection requires private platform authorization",
		});
	}
	const isGuarded =
		input.requireRunning === true ||
		input.resumeOnly === true ||
		input.confirmErasure === true;
	if (isGuarded && !token) {
		throw new HTTPException(503, {
			message:
				"Guarded sandbox operations require private platform authorization; nothing was done",
		});
	}
	token ??= await createSandboxToken(scope.organizationId, scope.projectId);
	let endpoint: string = action;
	const body: Record<string, unknown> = { scope };
	if (input.machineType !== undefined) {
		body.launch = { machineType: input.machineType };
	}
	if (action === "exec") {
		body.command = input.command;
		body.options = { cwd: input.cwd, timeoutMs: input.timeoutMs };
	}
	if (action === "files-write") {
		endpoint = "files/write";
		body.path = input.path;
		body.content = input.content;
	}
	if (action === "process-start") {
		endpoint = "processes/start";
		body.command = input.command;
		body.options = { processId: input.processId, cwd: input.cwd };
	}
	if (action === "process-get") {
		endpoint = "processes/peek";
		body.processId = input.processId;
	}
	if (action === "process-kill") {
		endpoint = "processes/kill";
		body.processId = input.processId;
	}
	if (action === "process-logs") {
		endpoint = "processes/logs";
		body.processId = input.processId;
		body.offset = input.offset;
		body.maxBytes = input.maxBytes;
	}
	if (isGuarded) {
		// The service sets the condition by the path. One that does not know it
		// answers 404, so it can never run the call without the condition.
		endpoint = `guarded/${endpoint}`;
	}
	let response: Response;
	try {
		response = await requestSandbox(scope.externalId, endpoint, body, {
			token,
			timeoutMs: 45000,
			throwOnError: false,
		});
	} catch {
		throw new HTTPException(503, {
			message:
				"Sandbox operation outcome may be uncertain; inspect state, never blindly replay commands",
		});
	}
	if (isGuarded && response.status === 404) {
		throw new HTTPException(503, {
			message:
				"The sandbox service does not support this guard yet; nothing was done",
		});
	}
	if (!response.ok) {
		const refusal = isGuarded ? await guardRefusal(response) : undefined;
		const status = [400, 401, 403, 404, 409, 429, 503].includes(response.status)
			? response.status
			: 502;
		throw new HTTPException(
			status as 400 | 401 | 403 | 404 | 409 | 429 | 503 | 502,
			{
				message:
					refusal ??
					"Sandbox operation failed; inspect state before retrying the same stable operation",
			},
		);
	}
	const result = record(await response.json());
	if (action === "exec") {
		if (
			typeof result.exitCode !== "number" ||
			typeof result.success !== "boolean"
		) {
			throw new HTTPException(502, { message: "Invalid sandbox exec result" });
		}
		return {
			ok: true,
			action,
			exitCode: result.exitCode,
			success: result.success,
			truncated: result.truncated === true,
			...(input.revealOutput === true
				? {
						stdout: String(result.stdout ?? "").slice(0, 1024 * 1024),
						stderr: String(result.stderr ?? "").slice(0, 1024 * 1024),
					}
				: {}),
		};
	}
	if (action === "process-start" || action === "process-get") {
		const process = processView(
			action === "process-start" ? result : result.process,
		);
		if (process && process.id !== input.processId) {
			throw new HTTPException(502, {
				message: "Sandbox process identity mismatch",
			});
		}
		return { ok: true, action, process };
	}
	if (action === "process-logs") {
		if (
			typeof result.chunk !== "string" ||
			result.chunk.length > 90000 ||
			!/^[A-Za-z0-9+/=]*$/.test(result.chunk) ||
			typeof result.nextOffset !== "number"
		) {
			throw new HTTPException(502, {
				message: "Invalid bounded process log response",
			});
		}
		return {
			ok: true,
			action,
			chunk: result.chunk,
			nextOffset: result.nextOffset,
			encoding: "base64",
		};
	}
	if (action === "files-write") {
		return {
			ok: true,
			action,
			path: String(input.path),
			bytes: Buffer.byteLength(String(input.content)),
		};
	}
	if (["info", "launch", "resume"].includes(action)) {
		const info = record(result.sandbox ?? result);
		return {
			ok: true,
			action,
			sandbox: {
				id: typeof info.id === "string" ? info.id : null,
				externalId: scope.externalId,
				status: typeof info.status === "string" ? info.status : null,
			},
		};
	}
	if (action === "destroy") {
		// An older sandbox service does not say.
		const answer = deletion.safeParse(result.deletion).data;
		return {
			ok: true,
			action,
			deletion: answer,
			...(input.confirmErasure === true &&
			answer === "accepted" &&
			result.erased === true
				? { erased: true as const }
				: {}),
		};
	}
	return { ok: true, action };
}

sandboxOperationRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{projectId}/operator-sandboxes",
		request: {
			params: z.object({ projectId: id }),
			query: z.object({ organizationId: id, ...sandboxListQuery }).strict(),
		},
		responses,
	}),
	async (c) => {
		const query = c.req.valid("query");
		const project = await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
			query.organizationId,
		);
		const rows = await db.query.sandbox.findMany({
			where: {
				projectId: project.id,
				organizationId: project.organizationId,
				...sandboxStatusWhere(query),
			},
			columns: {
				id: true,
				externalId: true,
				status: true,
				destroyedReason: true,
				createdAt: true,
				lastActiveAt: true,
			},
		});
		c.header("Cache-Control", "no-store");
		return c.json(
			{
				sandboxes: rows
					.filter((row) => !isPlatformSandboxId(row.externalId))
					.map((row) => ({
						id: row.id,
						externalId: row.externalId,
						status: row.status,
						destroyedReason: row.destroyedReason,
						createdAt: row.createdAt.toISOString(),
						lastActiveAt: row.lastActiveAt.toISOString(),
					})),
			},
			200,
		);
	},
);

sandboxOperationRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{projectId}/sandbox-guards",
		description:
			"Which guards the instance of the sandbox service that answers supports. Others can differ during a release; a guarded call to one without support fails and does nothing",
		request: {
			params: z.object({ projectId: id }),
			query: z.object({ organizationId: id }).strict(),
		},
		responses: {
			200: {
				description: "Supported guards",
				content: {
					"application/json": {
						schema: z.object({ guards: z.array(z.enum(SANDBOX_GUARDS)) }),
					},
				},
			},
			401: message,
			403: message,
			404: message,
			503: message,
		},
	}),
	async (c) => {
		await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
			c.req.valid("query").organizationId,
		);
		c.header("Cache-Control", "no-store");
		if (!getSandboxAuthToken()) {
			// Guarded calls need it, see `relay`.
			return c.json({ guards: [] }, 200);
		}
		try {
			return c.json({ guards: await fetchSandboxGuards() }, 200);
		} catch {
			throw new HTTPException(503, {
				message: "Sandbox service did not say which guards it supports",
			});
		}
	},
);

function registerOperation(action: Action) {
	sandboxOperationRoutes.openapi(
		createRoute({
			method: "post",
			path: `/{projectId}/sandbox-operations/{sandboxId}/${action}`,
			request: {
				params,
				body: {
					required: true,
					content: { "application/json": { schema: schemas[action] } },
				},
			},
			responses,
		}),
		async (c) => {
			const { projectId, sandboxId } = c.req.valid("param");
			const input = c.req.valid("json");
			const project = await authorize(
				c.get("user")?.id,
				projectId,
				input.organizationId,
			);
			if (sandboxId.startsWith(BUILD_SANDBOX_PREFIX)) {
				throw new HTTPException(404, { message: "Sandbox not found" });
			}
			if (
				input.confirmation !== projectId ||
				input.sandboxConfirmation !== sandboxId
			) {
				throw new HTTPException(400, {
					message: "Confirm exact project ID and external sandbox ID",
				});
			}
			if ("resumeOnly" in input && input.resumeOnly && input.machineType) {
				throw new HTTPException(400, {
					message: "resumeOnly keeps the machine's size; omit machineType",
				});
			}
			if (
				action === "files-write" &&
				Buffer.byteLength(String((input as Record<string, unknown>).content)) >
					1024 * 1024
			) {
				throw new HTTPException(413, { message: "File content exceeds 1 MiB" });
			}
			const binding = await db.query.projectSandboxBinding.findFirst({
				where: { projectId: project.id },
				columns: { bindingName: true },
			});
			const scope = {
				organizationId: project.organizationId,
				projectId: project.id,
				externalId: sandboxId,
				bindingName: binding?.bindingName ?? "Sandbox",
			};
			c.header("Cache-Control", "no-store");
			return c.json(
				await relay(action, scope, input as Record<string, unknown>),
				200,
			);
		},
	);
}
for (const action of Object.keys(schemas) as Action[]) {
	registerOperation(action);
}
sandboxOperationRoutes.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json(
				{
					message:
						"Sandbox operator request failed; no source or provider output is included",
				},
				500,
			),
);
