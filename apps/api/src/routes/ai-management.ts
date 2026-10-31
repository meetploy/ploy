import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	configureManagedAI,
	getManagedAIModels,
	issueManagedAIDelegation,
	revokeManagedAIDelegation,
} from "@/services/ai-management.js";

import type { ServerTypes } from "@/vars.js";
import type { RouteHandler } from "@hono/zod-openapi";

export const aiManagementRoutes = new OpenAPIHono<ServerTypes>();
aiManagementRoutes.use("/*", bodyLimit({ maxSize: 64 * 1024 }));
const id = z.string().min(1).max(256);
const base = "/{orgId}/projects/{projectId}/ai";
const params = z.object({ orgId: id, projectId: id });
const scope = z
	.object({
		deploymentId: id.optional(),
		tenantId: id,
		taskId: id,
		models: z.array(id).min(1).max(100),
		ttlSeconds: z.number().int().min(1).max(600),
		maxRequests: z.number().int().min(1).max(2_147_483_647).optional(),
		rate: z
			.object({
				requests: z.number().int().min(1).max(2_147_483_647),
				windowSeconds: z.number().int().min(1).max(600),
			})
			.strict()
			.optional(),
	})
	.strict();
const catalogSchema = z.record(z.string(), z.unknown());
const error = {
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
	description: "Request rejected",
};
const errors = {
	400: error,
	401: error,
	403: error,
	404: error,
	413: error,
	502: error,
};

aiManagementRoutes.use("/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	c.header("Pragma", "no-cache");
	const user = c.get("user");
	const session = c.get("session");
	if (!user || !session || session.expiresAt <= new Date()) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	await next();
});

const issueRoute = createRoute({
	method: "post",
	path: `${base}/delegations`,
	request: {
		params,
		body: {
			required: true,
			content: { "application/json": { schema: scope } },
		},
	},
	responses: {
		200: {
			description:
				"Short-lived task AI credential; shown once, never a project credential",
			content: {
				"application/json": {
					schema: z.object({
						token: z.string(),
						grantId: z.string(),
						expiresAt: z.number().int(),
					}),
				},
			},
		},
		...errors,
	},
});
const handleIssue: RouteHandler<typeof issueRoute, ServerTypes> = async (c) => {
	const { orgId, projectId } = c.req.valid("param");
	return c.json(
		await issueManagedAIDelegation(
			c.get("user")!.id,
			orgId,
			projectId,
			c.req.valid("json"),
			c.get("session")!.expiresAt.getTime(),
		),
		200,
	);
};
aiManagementRoutes.openapi(issueRoute, handleIssue);

const revokeRoute = createRoute({
	method: "post",
	path: `${base}/delegations/{grantId}/revoke`,
	request: {
		params: params.extend({ grantId: id }),
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.object({ confirmation: z.literal("REVOKE") }).strict(),
				},
			},
		},
	},
	responses: {
		200: {
			description:
				"Future admissions revoked durably; in-flight inference is unchanged",
			content: {
				"application/json": { schema: z.object({ revoked: z.literal(true) }) },
			},
		},
		...errors,
	},
});
const handleRevoke: RouteHandler<typeof revokeRoute, ServerTypes> = async (
	c,
) => {
	const { orgId, projectId, grantId } = c.req.valid("param");
	return c.json(
		await revokeManagedAIDelegation(
			c.get("user")!.id,
			orgId,
			projectId,
			grantId,
		),
		200,
	);
};
aiManagementRoutes.openapi(revokeRoute, handleRevoke);

const configureRoute = createRoute({
	method: "patch",
	path: `${base}/configuration`,
	request: {
		params,
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.object({ enabled: z.boolean() }).strict(),
				},
			},
		},
	},
	responses: {
		200: {
			description: "Own-project AI flag; no plan or credit changes",
			content: {
				"application/json": {
					schema: z.object({ projectId: z.string(), enabled: z.boolean() }),
				},
			},
		},
		...errors,
	},
});
const handleConfigure: RouteHandler<
	typeof configureRoute,
	ServerTypes
> = async (c) => {
	const { orgId, projectId } = c.req.valid("param");
	return c.json(
		await configureManagedAI(
			c.get("user")!.id,
			orgId,
			projectId,
			c.req.valid("json").enabled,
		),
		200,
	);
};
aiManagementRoutes.openapi(configureRoute, handleConfigure);

const modelsRoute = createRoute({
	method: "get",
	path: `${base}/models`,
	request: { params },
	responses: {
		200: {
			description:
				"Actual upstream model catalog; no inference and no broad credential returned",
			content: { "application/json": { schema: catalogSchema } },
		},
		...errors,
	},
});
const handleModels: RouteHandler<typeof modelsRoute, ServerTypes> = async (
	c,
) => {
	const { orgId, projectId } = c.req.valid("param");
	return c.json(
		await getManagedAIModels(c.get("user")!.id, orgId, projectId),
		200,
	);
};
aiManagementRoutes.openapi(modelsRoute, handleModels);
