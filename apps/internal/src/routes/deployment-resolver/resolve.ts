import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	resolveDeployment,
	resolveRuntimeDeployment,
} from "@/services/deployment-resolver.js";

import {
	getInternalApiSecret,
	verifyInternalApiRequest,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const resolveRoutes = new OpenAPIHono<ServerTypes>();

resolveRoutes.use("*", async (c, next) => {
	let secret: string;
	try {
		secret = getInternalApiSecret(
			process.env.PLOY_INTERNAL_API_SECRET,
			process.env.NODE_ENV,
		);
	} catch {
		throw new HTTPException(503, {
			message: "Deployment resolver authentication is not configured",
		});
	}

	if (!(await verifyInternalApiRequest(c.req.raw, secret))) {
		throw new HTTPException(401, {
			message: "Invalid deployment resolver authentication",
		});
	}

	await next();
});

const runtimeScopePattern = /^[A-Za-z0-9_-]{1,64}$/;
const runtimeHostPattern = /^[A-Za-z0-9.-]{1,253}$/;

resolveRoutes.get("/runtime/:projectId/:deploymentId", async (c) => {
	const projectId = c.req.param("projectId");
	const deploymentId = c.req.param("deploymentId");
	const host = c.req.query("host");
	if (
		!runtimeScopePattern.test(projectId) ||
		!runtimeScopePattern.test(deploymentId) ||
		!host ||
		!runtimeHostPattern.test(host) ||
		host.startsWith(".") ||
		host.endsWith(".")
	) {
		return c.json({ error: "Invalid runtime deployment scope" }, 400);
	}

	return c.json(
		await resolveRuntimeDeployment(projectId, deploymentId, host.toLowerCase()),
	);
});

const resolveDeploymentRoute = createRoute({
	method: "get",
	path: "/resolve",
	request: {
		query: z.object({
			url: z.string(),
			// Skew-protection pin: resolve to this exact deployment id (validated)
			// instead of the latest deployment for the host. Bounded to a
			// deployment-id shape as defense in depth against oversized inputs.
			pin: z
				.string()
				.regex(/^[A-Za-z0-9_-]{1,64}$/)
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						// Absent when the host redirects instead of serving.
						deploymentId: z.string().optional(),
						projectKind: z.enum(["static", "dynamic"]).optional(),
						organizationId: z.string(),
						// When set, the caller must respond with this redirect and
						// serve nothing. `url` is an absolute base; the caller appends
						// the request path and query.
						redirect: z
							.object({
								url: z.string(),
								statusCode: z.number(),
							})
							.optional(),
						environmentVariables: z.record(z.string(), z.string()).optional(),
						databaseBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									databaseId: z.string(),
								}),
							)
							.optional(),
						queueBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									queueId: z.string(),
									queueName: z.string(),
								}),
							)
							.optional(),
						cacheBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									cacheId: z.string(),
									cacheName: z.string(),
								}),
							)
							.optional(),
						stateBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									stateId: z.string(),
									stateName: z.string(),
								}),
							)
							.optional(),
						fsBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									fsId: z.string(),
									fsName: z.string(),
								}),
							)
							.optional(),
						workflowBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									workflowId: z.string(),
									workflowName: z.string(),
								}),
							)
							.optional(),
						timerBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									timerId: z.string(),
									timerName: z.string(),
								}),
							)
							.optional(),
						authBinding: z
							.object({
								bindingName: z.string(),
								databaseId: z.string(),
							})
							.optional(),
						sandboxBindings: z
							.array(
								z.object({
									bindingName: z.string(),
								}),
							)
							.optional(),
						ai: z.boolean().optional(),
						logLevel: z
							.enum(["trace", "debug", "info", "warn", "error"])
							.optional(),
					}),
				},
			},
			description: "Project ID and deployment ID resolved from deployment URL",
		},
	},
});

resolveRoutes.openapi(resolveDeploymentRoute, async (c) => {
	const { url, pin } = c.req.valid("query");

	const result = await resolveDeployment(url, pin);

	return c.json({
		projectId: result.projectId,
		deploymentId: result.deploymentId,
		projectKind: result.projectKind,
		organizationId: result.organizationId,
		redirect: result.redirect,
		environmentVariables: result.environmentVariables,
		databaseBindings: result.databaseBindings,
		queueBindings: result.queueBindings,
		cacheBindings: result.cacheBindings,
		stateBindings: result.stateBindings,
		fsBindings: result.fsBindings,
		workflowBindings: result.workflowBindings,
		timerBindings: result.timerBindings,
		authBinding: result.authBinding
			? {
					bindingName: result.authBinding.bindingName,
					databaseId: result.authBinding.databaseId,
				}
			: undefined,
		sandboxBindings: result.sandboxBindings,
		ai: result.ai,
		logLevel: result.logLevel,
	});
});
