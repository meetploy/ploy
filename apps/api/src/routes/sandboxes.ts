import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { sandboxListQuery, sandboxStatusWhere } from "@/lib/sandbox-listing.js";
import {
	fetchActiveSandboxIds,
	getSandboxAuthToken,
	postToSandboxService,
} from "@/lib/sandbox-service-client.js";
import {
	assertOrganizationManager,
	assertOrganizationMember,
} from "@/middleware/organization-role.js";

import { db, ProjectStatus } from "@meetploy/db";
import {
	BUILD_SANDBOX_PREFIX,
	createSandboxToken,
	isPlatformSandboxId,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

const sandboxRoutes = new OpenAPIHono<ServerTypes>();

const messageSchema = z.object({ message: z.string() });

const sandboxSchema = z.object({
	id: z.string(),
	externalId: z.string(),
	status: z.string(),
	image: z.string(),
	createdAt: z.string(),
	lastActiveAt: z.string(),
	// Set when the sandbox was retired without an explicit destroy.
	destroyedReason: z.string().nullable(),
	// True iff a command is in flight right now (from the control plane).
	active: z.boolean(),
});

// Verify the user can access the project and return its org.
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ projectId: string; organizationId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId },
	});
	const orgIds = userOrgs.map((uo) => uo.organizationId);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: { in: orgIds },
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	return { projectId: project.id, organizationId: project.organizationId };
}

// Sandbox namespaces are addressed by binding name; default to "Sandbox" when a
// project has not declared one in ploy.yaml yet.
async function resolveBindingName(projectId: string): Promise<string> {
	const binding = await db.query.projectSandboxBinding.findFirst({
		where: { projectId },
	});
	return binding?.bindingName ?? "Sandbox";
}

async function buildScope(
	organizationId: string,
	projectId: string,
	externalId: string,
) {
	if (externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
		throw new HTTPException(404, { message: "Sandbox not found" });
	}
	return {
		organizationId,
		projectId,
		bindingName: await resolveBindingName(projectId),
		externalId,
	};
}

function refusalMessage(text: string): string | undefined {
	try {
		const body = JSON.parse(text) as { error?: unknown } | null;
		return typeof body?.error === "string" ? body.error : undefined;
	} catch {
		return undefined;
	}
}

async function relaySandboxAction(
	action: string,
	externalId: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	// Authenticate to the control plane for the scope this API already authorized.
	// Prefer the static SANDBOX_AUTH_TOKEN (a simple shared secret — easier to
	// configure on the bare-metal control plane); fall back to a signed scope
	// token (same mechanism as the worker binding token) when it isn't set.
	const scope = body.scope as
		| { organizationId?: string; projectId?: string; deploymentId?: string }
		| undefined;
	let token = getSandboxAuthToken();
	if (!token && scope?.organizationId && scope.projectId) {
		token = await createSandboxToken(
			scope.organizationId,
			scope.projectId,
			scope.deploymentId,
		);
	}
	const response = await postToSandboxService(externalId, action, body, token);
	const text = await response.text();
	if (response.status === 400 || response.status === 409) {
		// The request or the project's sandbox policy is at fault, not the service.
		throw new HTTPException(response.status, {
			message: refusalMessage(text) ?? `Sandbox ${action} refused`,
		});
	}
	if (!response.ok) {
		throw new HTTPException(502, {
			message: `Sandbox ${action} failed: ${text || response.statusText}`,
		});
	}
	return text ? (JSON.parse(text) as unknown) : { ok: true };
}

// ---------------------------------------------------------------------------
// List sandboxes for a project
// ---------------------------------------------------------------------------
const listSandboxesRoute = createRoute({
	method: "get",
	path: "/{id}/sandboxes",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object(sandboxListQuery),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ sandboxes: z.array(sandboxSchema) }),
				},
			},
			description:
				"Sandboxes for the project; destroyed ones only when requested",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Project not found",
		},
	},
});

sandboxRoutes.openapi(listSandboxesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	await verifyProjectAccess(user.id, id);

	const sandboxes = (
		await db.query.sandbox.findMany({
			where: { projectId: id, ...sandboxStatusWhere(c.req.valid("query")) },
		})
	).filter((sandbox) => !isPlatformSandboxId(sandbox.externalId));

	// Merge in the live command-in-flight state from the control plane so the
	// UI can show a true active/idle distinction (best-effort: idle if down).
	const activeIds = await fetchActiveSandboxIds(sandboxes.map((s) => s.id));

	return c.json(
		{
			sandboxes: sandboxes.map((s) => ({
				id: s.id,
				externalId: s.externalId,
				status: s.status,
				image: s.image,
				createdAt: s.createdAt.toISOString(),
				lastActiveAt: s.lastActiveAt.toISOString(),
				destroyedReason: s.destroyedReason,
				active: activeIds.has(s.id),
			})),
		},
		200,
	);
});

// ---------------------------------------------------------------------------
// Lifecycle actions (launch / resume / stop / destroy)
// ---------------------------------------------------------------------------
const actionParams = z.object({ id: z.string(), externalId: z.string() });
const actionResultSchema = z.object({}).passthrough();

function actionResponses(description: string) {
	return {
		200: {
			content: { "application/json": { schema: actionResultSchema } },
			description,
		},
		400: {
			content: { "application/json": { schema: messageSchema } },
			description: "Invalid request",
		},
		401: {
			content: { "application/json": { schema: messageSchema } },
			description: "Unauthorized",
		},
		403: {
			content: { "application/json": { schema: messageSchema } },
			description: "Requires an organization owner or admin",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Project not found",
		},
		409: {
			content: { "application/json": { schema: messageSchema } },
			description: "Refused by the project's sandbox policy",
		},
		502: {
			content: { "application/json": { schema: messageSchema } },
			description: "Sandbox service error",
		},
	};
}

const launchRoute = createRoute({
	method: "post",
	path: "/{id}/sandboxes/{externalId}/launch",
	request: {
		params: actionParams,
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							image: z.string().optional(),
							env: z.record(z.string(), z.string()).optional(),
							sleepAfterS: z.number().optional(),
							keepAlive: z.boolean().optional(),
						})
						.optional(),
				},
			},
			required: false,
		},
	},
	responses: actionResponses("Sandbox launched"),
});

sandboxRoutes.openapi(launchRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, externalId } = c.req.param();
	const { organizationId } = await verifyProjectAccess(user.id, id);
	await assertOrganizationMember(user.id, organizationId);
	const launch = c.req.valid("json");
	// Choosing the image or keeping a sandbox alive changes what runs and what
	// it costs; plain launches stay open to members other than viewers.
	if (
		launch?.image !== undefined ||
		launch?.keepAlive !== undefined ||
		launch?.sleepAfterS !== undefined
	) {
		await assertOrganizationManager(user.id, organizationId);
	}

	const scope = await buildScope(organizationId, id, externalId);
	const result = await relaySandboxAction("launch", externalId, {
		scope,
		launch: launch
			? {
					image: launch.image,
					envVars: launch.env,
					sleepAfterS: launch.sleepAfterS,
					keepAlive: launch.keepAlive,
				}
			: undefined,
	});
	return c.json(result as Record<string, unknown>, 200);
});

function simpleActionRoute(action: "resume" | "stop") {
	const route = createRoute({
		method: "post",
		path: `/{id}/sandboxes/{externalId}/${action}`,
		request: { params: actionParams },
		responses: actionResponses(`Sandbox ${action}`),
	});

	sandboxRoutes.openapi(route, async (c) => {
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const { id, externalId } = c.req.param();
		const { organizationId } = await verifyProjectAccess(user.id, id);
		await assertOrganizationMember(user.id, organizationId);
		const scope = await buildScope(organizationId, id, externalId);
		const result = await relaySandboxAction(action, externalId, { scope });
		return c.json(result as Record<string, unknown>, 200);
	});
}

simpleActionRoute("resume");
simpleActionRoute("stop");

// ---------------------------------------------------------------------------
// Destroy: permanently deletes the sandbox and its disk. Owners/admins only,
// confirmed by typing DELETE.
// ---------------------------------------------------------------------------
const destroyRoute = createRoute({
	method: "post",
	path: "/{id}/sandboxes/{externalId}/destroy",
	request: {
		params: actionParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({ confirm: z.string().optional() }).optional(),
				},
			},
			required: false,
		},
	},
	responses: actionResponses("Sandbox destroyed"),
});

sandboxRoutes.openapi(destroyRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, externalId } = c.req.param();
	const { organizationId } = await verifyProjectAccess(user.id, id);
	await assertOrganizationManager(user.id, organizationId);
	if (c.req.valid("json")?.confirm !== "DELETE") {
		throw new HTTPException(400, {
			message: 'Destroying a sandbox is permanent; confirm with "DELETE"',
		});
	}
	const scope = await buildScope(organizationId, id, externalId);
	const result = await relaySandboxAction("destroy", externalId, { scope });
	return c.json(result as Record<string, unknown>, 200);
});

// ---------------------------------------------------------------------------
// Supply secrets to a sandbox
// ---------------------------------------------------------------------------
const secretsRoute = createRoute({
	method: "post",
	path: "/{id}/sandboxes/{externalId}/secrets",
	request: {
		params: actionParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({ vars: z.record(z.string(), z.string()) }),
				},
			},
		},
	},
	responses: actionResponses("Secrets applied"),
});

sandboxRoutes.openapi(secretsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, externalId } = c.req.param();
	const { organizationId } = await verifyProjectAccess(user.id, id);
	await assertOrganizationManager(user.id, organizationId);
	const { vars } = c.req.valid("json");

	const scope = await buildScope(organizationId, id, externalId);
	const result = await relaySandboxAction("env", externalId, { scope, vars });
	return c.json(result as Record<string, unknown>, 200);
});

export default sandboxRoutes;
