import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	getSandboxAuthToken,
	getSandboxServiceBaseUrl,
} from "@/lib/sandbox-service-client.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, ProjectStatus } from "@meetploy/db";
import {
	NATIVE_SETUP_DIAGNOSTIC_PHASES,
	NATIVE_SETUP_DIAGNOSTIC_V1,
	BOAT_RECIPE_MAINTENANCE_ACTIONS,
	NATIVE_BOAT_POLICY_MAX_TTL_SECONDS,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const sandboxRecipeRoutes = new OpenAPIHono<ServerTypes>();
sandboxRecipeRoutes.use("*", bodyLimit({ maxSize: 8 * 1024 * 1024 }));
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const scopeSchema = z
	.object({
		organizationId: z.string().min(1).max(128),
		confirmation: z.string().min(1),
	})
	.strict();
const prepareSchema = scopeSchema
	.extend({
		sourceKind: z.literal("boat-setup"),
		idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
		setupScript: z.string().min(1).max(32768),
		sourceDigest: digest,
		runtimeBundleDigest: digest,
		cliVersions: z.record(
			z.string().min(1).max(128),
			z.string().min(1).max(128),
		),
		artifacts: z
			.array(
				z
					.object({
						name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/),
						sha256: digest,
						contentBase64: z.string().max(2_800_000),
					})
					.strict(),
			)
			.min(1)
			.max(4),
	})
	.strict();
const projectParams = z.object({ projectId: z.string().min(1).max(128) });
const operationParams = projectParams.extend({
	// Interpolated into the sandbox service URL, so it must stay one segment.
	operationId: z
		.string()
		.min(1)
		.max(128)
		.regex(/^[A-Za-z0-9_-]+$/),
});
const resultSchema = z.object({
	operation: z.object({
		id: z.string(),
		organizationId: z.string(),
		projectId: z.string(),
		provider: z.literal("boat"),
		sourceKind: z.literal("boat-setup"),
		phase: z.string(),
		sourceDigest: z.string(),
		errorCode: z.string().nullable(),
		primaryFailure: z
			.object({
				version: z.literal(1),
				code: z.literal("boat_recipe_setup_failed"),
				operationId: z.string().min(1).max(128),
				sourceDigest: digest,
				phase: z.literal("setup"),
				observedAt: z.iso.datetime({ precision: 3 }),
				providerState: z.enum(["ready", "running", "idle"]),
				setupStatus: z.literal("failed"),
				exitCode: z.null(),
				guestReported: z
					.object({
						version: z.literal(1),
						kind: z.literal("guest-reported"),
						producer: z.literal(NATIVE_SETUP_DIAGNOSTIC_V1.producer),
						sourceSha256: z.literal(NATIVE_SETUP_DIAGNOSTIC_V1.bodySha256),
						phase: z.enum(NATIVE_SETUP_DIAGNOSTIC_PHASES),
						exitCode: z.number().int().min(0).max(255),
					})
					.strict()
					.nullable()
					.default(null),
			})
			.strict()
			.nullable()
			.default(null),
		cleanupErrorCode: z
			.enum([
				"boat_provider_retryable",
				"boat_recipe_cleanup_requires_reconciled_sandbox",
			])
			.nullable()
			.default(null),
		expiresAt: z.string(),
		templateName: z.string(),
		templateSnapshotId: z.string().nullable(),
		provenance: z.record(z.string(), z.unknown()).nullable(),
		machineCleanup: z
			.enum(["not-started", "pending", "completed"])
			.default("not-started"),
		verifiedIsolation: z.literal(false),
	}),
	policy: z
		.object({
			provider: z.literal("boat"),
			sourceKind: z.literal("boat-setup"),
			image: z.null(),
			templateName: z.string(),
			templateSnapshotId: z.string(),
			capabilityProfile: z.literal("isolated"),
			revision: z.number(),
			executionLimits: z
				.object({
					machineType: z.literal("small"),
					ttlSeconds: z
						.number()
						.int()
						.min(1)
						.max(NATIVE_BOAT_POLICY_MAX_TTL_SECONDS),
				})
				.strict(),
			verifiedImageIsolation: z.literal(false),
		})
		.optional(),
});
const result = {
	description:
		"Native Boat recipe operation; NOT OCI import or isolation attestation",
	content: { "application/json": { schema: resultSchema } },
};
const error = {
	description: "Authorization, scope, admission or provider error",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};
const responses = {
	200: result,
	400: error,
	401: error,
	403: error,
	404: error,
	409: error,
	413: error,
	503: error,
};

async function authorize(
	userId: string | undefined,
	projectId: string,
	organizationId: string,
) {
	if (!userId) {
		throw new HTTPException(401, { message: "Unauthorized" });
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
			message: "Recipe project not found in organization",
		});
	}
	await assertOrganizationManager(userId, project.organizationId);
	return project;
}

async function requestRecipe(
	method: "GET" | "POST",
	path: string,
	owner: { organizationId: string; id: string },
	body?: Record<string, unknown>,
	refusals: Partial<Record<number, string>> = {},
) {
	const token = getSandboxAuthToken();
	if (!token) {
		throw new HTTPException(503, {
			message: "Private recipe service authorization is not configured",
		});
	}
	const url = new URL(`${getSandboxServiceBaseUrl()}/v1/recipes/${path}`);
	if (method === "GET") {
		url.searchParams.set("organizationId", owner.organizationId);
		url.searchParams.set("projectId", owner.id);
	}
	let response: Response;
	try {
		response = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: body
				? JSON.stringify({
						...body,
						organizationId: owner.organizationId,
						projectId: owner.id,
					})
				: undefined,
			signal: AbortSignal.timeout(25_000),
			redirect: "error",
		});
	} catch {
		throw new HTTPException(503, {
			message:
				"Recipe service unavailable; use the same operation and idempotency key to reconcile",
		});
	}
	if (!response.ok) {
		const status = [400, 401, 403, 404, 409, 413].includes(response.status)
			? response.status
			: 503;
		throw new HTTPException(status as 400 | 401 | 403 | 404 | 409 | 413 | 503, {
			message:
				refusals[status] ??
				(status === 409
					? "Recipe admission or step conflict; inspect status before retrying"
					: "Recipe service rejected this scoped operation"),
		});
	}
	const data = resultSchema.safeParse(await response.json());
	const primaryFailure = data.success
		? data.data.operation.primaryFailure
		: null;
	if (
		!data.success ||
		data.data.operation.organizationId !== owner.organizationId ||
		data.data.operation.projectId !== owner.id ||
		(primaryFailure &&
			(primaryFailure.operationId !== data.data.operation.id ||
				primaryFailure.sourceDigest !== data.data.operation.sourceDigest ||
				(primaryFailure.guestReported &&
					primaryFailure.sourceDigest !==
						`sha256:${NATIVE_SETUP_DIAGNOSTIC_V1.entrySha256}`)))
	) {
		throw new HTTPException(503, {
			message: "Recipe service returned an invalid or mismatched scope",
		});
	}
	return data.data;
}

sandboxRecipeRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-recipes",
		request: {
			params: projectParams,
			body: {
				required: true,
				content: { "application/json": { schema: prepareSchema } },
			},
		},
		responses,
	}),
	async (c) => {
		const input = c.req.valid("json");
		const owner = await authorize(
			c.get("user")?.id,
			c.req.valid("param").projectId,
			input.organizationId,
		);
		if (input.confirmation !== owner.id) {
			throw new HTTPException(400, {
				message: "Confirm exact project ID before approving source bytes",
			});
		}
		c.header("Cache-Control", "no-store");
		return c.json(await requestRecipe("POST", "prepare", owner, input), 200);
	},
);

sandboxRecipeRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{projectId}/sandbox-recipes/{operationId}",
		request: {
			params: operationParams,
			query: z.object({ organizationId: z.string().min(1) }),
		},
		responses,
	}),
	async (c) => {
		const { projectId, operationId } = c.req.valid("param");
		const owner = await authorize(
			c.get("user")?.id,
			projectId,
			c.req.valid("query").organizationId,
		);
		c.header("Cache-Control", "no-store");
		return c.json(
			await requestRecipe("GET", encodeURIComponent(operationId), owner),
			200,
		);
	},
);

sandboxRecipeRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-recipes/{operationId}/advance",
		request: {
			params: operationParams,
			body: {
				required: true,
				content: { "application/json": { schema: scopeSchema } },
			},
		},
		responses,
	}),
	async (c) => {
		const { projectId, operationId } = c.req.valid("param");
		const input = c.req.valid("json");
		const owner = await authorize(
			c.get("user")?.id,
			projectId,
			input.organizationId,
		);
		if (input.confirmation !== owner.id) {
			throw new HTTPException(400, {
				message:
					"Confirm exact project ID before advancing recipe provisioning",
			});
		}
		c.header("Cache-Control", "no-store");
		return c.json(
			await requestRecipe(
				"POST",
				`${encodeURIComponent(operationId)}/advance`,
				owner,
				input,
			),
			200,
		);
	},
);

sandboxRecipeRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-recipes/{operationId}/cleanup",
		request: {
			params: operationParams,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: scopeSchema.extend({
							cleanupConfirmation: z.literal("DELETE"),
						}),
					},
				},
			},
		},
		responses,
	}),
	async (c) => {
		const { projectId, operationId } = c.req.valid("param");
		const input = c.req.valid("json");
		const owner = await authorize(
			c.get("user")?.id,
			projectId,
			input.organizationId,
		);
		if (input.confirmation !== owner.id) {
			throw new HTTPException(400, {
				message:
					"Confirm exact project ID before cleaning up its owned recipe builder",
			});
		}
		c.header("Cache-Control", "no-store");
		return c.json(
			await requestRecipe(
				"POST",
				`${encodeURIComponent(operationId)}/cleanup`,
				owner,
				input,
			),
			200,
		);
	},
);

sandboxRecipeRoutes.openapi(
	createRoute({
		method: "post",
		path: "/{projectId}/sandbox-recipes/{operationId}/activate",
		request: {
			params: operationParams,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: scopeSchema.extend({
							expectedRevision: z
								.number()
								.int()
								.min(1)
								.max(Number.MAX_SAFE_INTEGER)
								.optional()
								.openapi({
									description:
										"Activate only if the project's sandbox policy is still at this revision. Otherwise nothing changes and the answer is 409",
								}),
						}),
					},
				},
			},
		},
		responses,
	}),
	async (c) => {
		const { projectId, operationId } = c.req.valid("param");
		const input = c.req.valid("json");
		const owner = await authorize(
			c.get("user")?.id,
			projectId,
			input.organizationId,
		);
		if (input.confirmation !== owner.id) {
			throw new HTTPException(400, {
				message:
					"Confirm exact project ID to select its native software recipe",
			});
		}
		c.header("Cache-Control", "no-store");
		const isGuarded = input.expectedRevision !== undefined;
		return c.json(
			await requestRecipe(
				"POST",
				`${encodeURIComponent(operationId)}/${isGuarded ? "activate-expected" : "activate"}`,
				owner,
				input,
				isGuarded
					? {
							404: "Nothing was activated: the recipe operation is unknown, or the recipe service does not support an expected revision yet",
							409: "Nothing was activated: the sandbox policy is not at the expected revision, or the recipe cannot be activated",
						}
					: undefined,
			),
			200,
		);
	},
);
const maintenancePinsSchema = scopeSchema
	.extend({
		expectedPhase: z.literal("setup"),
		expectedSourceDigest: digest,
		expectedRecipeHash: digest,
		expectedSandboxId: z.string().regex(/^bx_[A-Za-z0-9_-]{1,125}$/),
		expectedExpiresAt: z.iso.datetime({ precision: 6 }),
		expectedCasToken: z.string().regex(/^v1:[0-9]{1,10}$/),
	})
	.strict();
const maintenanceIntentSchema = z
	.object({
		version: z.literal(1),
		id: z.string().uuid(),
		action: z.enum(["artifact-upload", "setup-start"]),
		status: z.enum(["intent", "partial", "unknown", "complete"]),
		acknowledgedArtifacts: z
			.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/))
			.max(4),
		gateReleased: z.boolean(),
	})
	.strict();
const maintenanceViewSchema = z
	.object({
		version: z.literal(1),
		action: z.enum(["view", ...BOAT_RECIPE_MAINTENANCE_ACTIONS]),
		operationId: z.string().max(128),
		recipeHash: digest,
		sourceDigest: digest,
		sandboxId: z.string().regex(/^bx_[A-Za-z0-9_-]{1,125}$/),
		expiresAt: z.iso.datetime({ precision: 6 }),
		casToken: z.string().regex(/^v1:[0-9]{1,10}$/),
		artifactsStaged: z.boolean(),
		setupGateReleased: z.boolean(),
		intent: maintenanceIntentSchema.nullable(),
		status: z.enum(["ready", "complete", "partial", "unknown", "waiting"]),
		observation: z
			.object({
				providerState: z.enum([
					"ready",
					"running",
					"idle",
					"pending",
					"unavailable",
					"unknown",
				]),
				setupStatus: z.enum([
					"pending",
					"running",
					"done",
					"failed",
					"unknown",
				]),
				holdsCreatorLogins: z.union([z.boolean(), z.literal("unknown")]),
				exitCode: z.null(),
				guestReported: z
					.object({
						version: z.literal(1),
						kind: z.literal("guest-reported"),
						producer: z.literal(NATIVE_SETUP_DIAGNOSTIC_V1.producer),
						sourceSha256: z.literal(NATIVE_SETUP_DIAGNOSTIC_V1.bodySha256),
						phase: z.enum(NATIVE_SETUP_DIAGNOSTIC_PHASES),
						exitCode: z.number().int().min(0).max(255),
					})
					.strict()
					.nullable(),
			})
			.strict()
			.nullable(),
	})
	.strict();
const maintenanceResultSchema = resultSchema.extend({
	maintenance: maintenanceViewSchema,
});
async function requestMaintenance(
	method: "GET" | "POST",
	operationId: string,
	action: "view" | (typeof BOAT_RECIPE_MAINTENANCE_ACTIONS)[number],
	owner: { id: string; organizationId: string },
	body?: Record<string, unknown>,
) {
	const token = getSandboxAuthToken();
	if (!token) {
		throw new HTTPException(503, {
			message: "Private maintenance authorization unavailable",
		});
	}
	const url = new URL(
		`${getSandboxServiceBaseUrl()}/v1/recipes/${encodeURIComponent(operationId)}/${action === "view" ? "maintenance" : action}`,
	);
	if (method === "GET") {
		url.searchParams.set("organizationId", owner.organizationId);
		url.searchParams.set("projectId", owner.id);
	}
	let response: Response;
	try {
		response = await fetch(url, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: body
				? JSON.stringify({
						...body,
						organizationId: owner.organizationId,
						projectId: owner.id,
					})
				: undefined,
			signal: AbortSignal.timeout(25000),
			redirect: "error",
		});
	} catch {
		throw new HTTPException(503, {
			message:
				"Maintenance outcome unavailable; inspect exact operation, never replay writes automatically",
		});
	}
	if (!response.ok) {
		throw new HTTPException(
			response.status === 400 ? 400 : response.status === 404 ? 404 : 409,
			{ message: "Scoped recipe maintenance rejected or uncertain" },
		);
	}
	let value: unknown;
	try {
		value = await response.json();
	} catch {
		throw new HTTPException(503, { message: "Invalid maintenance response" });
	}
	const data = maintenanceResultSchema.safeParse(value);
	if (
		!data.success ||
		data.data.operation.id !== operationId ||
		data.data.operation.organizationId !== owner.organizationId ||
		data.data.operation.projectId !== owner.id ||
		data.data.maintenance.operationId !== operationId ||
		(data.data.maintenance.status === "complete" &&
			data.data.maintenance.intent !== null &&
			data.data.maintenance.intent.status !== "complete") ||
		(action === "artifact-upload" &&
			data.data.maintenance.status === "complete" &&
			!data.data.maintenance.artifactsStaged) ||
		(action === "setup-start" &&
			data.data.maintenance.status === "complete" &&
			!data.data.maintenance.setupGateReleased) ||
		(body && data.data.operation.phase !== body.expectedPhase) ||
		(body && data.data.maintenance.casToken === body.expectedCasToken) ||
		!Number.isFinite(Date.parse(data.data.operation.expiresAt)) ||
		Date.parse(data.data.operation.expiresAt) !==
			Date.parse(data.data.maintenance.expiresAt) ||
		data.data.maintenance.action !== action ||
		data.data.maintenance.recipeHash !==
			(body?.expectedRecipeHash ?? data.data.maintenance.recipeHash) ||
		data.data.maintenance.sourceDigest !== data.data.operation.sourceDigest ||
		(body &&
			(data.data.maintenance.sourceDigest !== body.expectedSourceDigest ||
				data.data.maintenance.sandboxId !== body.expectedSandboxId ||
				data.data.maintenance.expiresAt !== body.expectedExpiresAt))
	) {
		throw new HTTPException(503, {
			message: "Invalid or mismatched maintenance response",
		});
	}
	return data.data;
}
function installMaintenanceRoutes() {
	const maintenanceResponses = {
		...responses,
		200: {
			description: "Scoped maintenance only; no snapshot or activation",
			content: { "application/json": { schema: maintenanceResultSchema } },
		},
	};
	sandboxRecipeRoutes.openapi(
		createRoute({
			method: "get",
			path: "/{projectId}/sandbox-recipes/{operationId}/maintenance",
			request: {
				params: operationParams,
				query: z
					.object({ organizationId: z.string().min(1).max(128) })
					.strict(),
			},
			responses: maintenanceResponses,
		}),
		async (c) => {
			const { projectId, operationId } = c.req.valid("param");
			const owner = await authorize(
				c.get("user")?.id,
				projectId,
				c.req.valid("query").organizationId,
			);
			c.header("Cache-Control", "no-store");
			return c.json(
				await requestMaintenance("GET", operationId, "view", owner),
				200,
			);
		},
	);
	for (const action of BOAT_RECIPE_MAINTENANCE_ACTIONS) {
		const body =
			action === "setup-start"
				? maintenancePinsSchema
						.extend({ releaseSetupGate: z.literal(true) })
						.strict()
				: maintenancePinsSchema;
		sandboxRecipeRoutes.openapi(
			createRoute({
				method: "post",
				path: `/{projectId}/sandbox-recipes/{operationId}/${action}`,
				request: {
					params: operationParams,
					body: {
						required: true,
						content: { "application/json": { schema: body } },
					},
				},
				responses: maintenanceResponses,
			}),
			async (c) => {
				const { projectId, operationId } = c.req.valid("param");
				const input = c.req.valid("json");
				const owner = await authorize(
					c.get("user")?.id,
					projectId,
					input.organizationId,
				);
				if (input.confirmation !== owner.id) {
					throw new HTTPException(400, {
						message: "Confirm exact maintenance project",
					});
				}
				c.header("Cache-Control", "no-store");
				return c.json(
					await requestMaintenance("POST", operationId, action, owner, input),
					200,
				);
			},
		);
	}
}
installMaintenanceRoutes();
