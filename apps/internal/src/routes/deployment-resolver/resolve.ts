import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import {
	resolveDeployment,
	resolveRuntimeDeployment,
	resolvePreflightDeployment,
} from "@/services/deployment-resolver.js";

import { db, RequestLogs } from "@meetploy/db";
import { decideRequestLogs, logger, requestLogMode } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER, resolveMaxLogLineChars } from "@meetploy/shared";
import { getWebAnalyticsSite } from "@meetploy/tools/web-analytics";

import type { ServerTypes } from "@/vars.js";

export const resolveRoutes = new OpenAPIHono<ServerTypes>();

// A host that serves nothing can still belong to a project, and the caller must
// not record a request to it either.
resolveRoutes.use("*", async (c, next) => {
	await next();
	if (c.res.status === 404 && requestLogMode() === "off") {
		c.header(REQUEST_LOGS_HEADER, "off");
	}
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

// The handler's build preflight loads a deployment that is still uploading,
// before it is marked successful and can serve traffic.
resolveRoutes.get("/preflight/:projectId/:deploymentId", async (c) => {
	const projectId = c.req.param("projectId");
	const deploymentId = c.req.param("deploymentId");
	if (
		!runtimeScopePattern.test(projectId) ||
		!runtimeScopePattern.test(deploymentId)
	) {
		return c.json({ error: "Invalid preflight deployment scope" }, 400);
	}

	const result = await resolvePreflightDeployment(projectId, deploymentId);
	if (!result) {
		return c.json({ error: "Preflight deployment not found" }, 404);
	}
	return c.json({
		...result,
		maxLogLineChars: resolveMaxLogLineChars(process.env.LOG_LINE_MAX_CHARS),
	});
});

// File storage behind a signed URL: who owns it and its signing version.
resolveRoutes.get("/fs/:fsId", async (c) => {
	const fsId = c.req.param("fsId");
	if (!runtimeScopePattern.test(fsId)) {
		return c.json({ error: "Invalid file storage ID" }, 400);
	}
	const storage = await db.query.fileStorage.findFirst({
		where: { id: fsId },
		columns: { organizationId: true, name: true, signingVersion: true },
		with: {
			bindings: {
				where: { project: { requestLogs: RequestLogs.OFF } },
				columns: { id: true },
				limit: 1,
			},
		},
	});
	if (!storage) {
		return c.json({ error: "File storage not found" }, 404);
	}
	const { bindings, ...record } = storage;
	if (bindings.length === 0) {
		return c.json(record);
	}
	decideRequestLogs("off");
	return c.json({ ...record, requestLogs: "off" as const });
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
						building: z.object({ buildUrl: z.string().url() }).optional(),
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
									maxObjectSize: z.number().nullable().optional(),
								}),
							)
							.optional(),
						fsStringBody: z.boolean().optional(),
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
						emailBinding: z
							.object({ bindingName: z.string().nullable() })
							.optional(),
						sandboxBindings: z
							.array(
								z.object({
									bindingName: z.string(),
								}),
							)
							.optional(),
						serviceBindings: z
							.array(
								z.object({
									bindingName: z.string(),
									targetProjectId: z.string(),
									targetDeploymentId: z.string(),
									targetHost: z.string(),
								}),
							)
							.optional(),
						unavailableServiceBindings: z.array(z.string()).optional(),
						ai: z.boolean().optional(),
						logLevel: z
							.enum(["trace", "debug", "info", "warn", "error"])
							.optional(),
						maxLogLineChars: z.number().int().nonnegative().optional(),
						cpuLimitMs: z.number().int().positive().optional(),
						jobCpuLimitsMs: z
							.object({
								cron: z.number().int().positive().optional(),
								queue: z.number().int().positive().optional(),
								timer: z.number().int().positive().optional(),
								workflow: z.number().int().positive().optional(),
								email: z.number().int().positive().optional(),
							})
							.optional(),
						usageLimited: z.boolean().optional(),
						// The host requires a Ploy sign-in before it serves anything.
						accessProtection: z
							.object({ signInUrl: z.string().url() })
							.optional(),
						requestLogs: z.enum(["full", "off"]),
						// The setting may have changed since it was read, so the caller
						// must treat the request as "off".
						requestLogsOutdated: z.literal(true).optional(),
						// Enabled browser web analytics for the project.
						webAnalytics: z
							.object({ siteToken: z.string(), autoInject: z.boolean() })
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
	const webAnalytics = result.deploymentId
		? await resolveWebAnalytics(result.projectId)
		: undefined;

	return c.json({
		projectId: result.projectId,
		deploymentId: result.deploymentId,
		projectKind: result.projectKind,
		organizationId: result.organizationId,
		building: result.building,
		redirect: result.redirect,
		environmentVariables: result.environmentVariables,
		databaseBindings: result.databaseBindings,
		queueBindings: result.queueBindings,
		cacheBindings: result.cacheBindings,
		stateBindings: result.stateBindings,
		fsBindings: result.fsBindings,
		fsStringBody: result.fsStringBody,
		workflowBindings: result.workflowBindings,
		timerBindings: result.timerBindings,
		authBinding: result.authBinding,
		emailBinding: result.emailBinding,
		sandboxBindings: result.sandboxBindings,
		serviceBindings: result.serviceBindings,
		unavailableServiceBindings: result.unavailableServiceBindings,
		ai: result.ai,
		logLevel: result.logLevel,
		maxLogLineChars: resolveMaxLogLineChars(process.env.LOG_LINE_MAX_CHARS),
		cpuLimitMs: result.cpuLimitMs,
		jobCpuLimitsMs: result.jobCpuLimitsMs,
		usageLimited: result.usageLimited,
		accessProtection: result.accessProtection,
		requestLogs: result.requestLogs,
		requestLogsOutdated: result.requestLogsOutdated,
		webAnalytics,
	});
});

/**
 * Web analytics is optional: an unavailable config store turns it off for
 * this resolution instead of failing the site.
 */
async function resolveWebAnalytics(projectId: string) {
	try {
		const site = await getWebAnalyticsSite(projectId);
		return site
			? { siteToken: site.siteToken, autoInject: site.autoInject }
			: undefined;
	} catch (error) {
		logger.warn("Web analytics config unavailable; serving without it", {
			projectId,
			error,
		});
		return undefined;
	}
}
