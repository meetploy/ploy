import { serve } from "@hono/node-server";
import { Hono } from "hono";

import {
	db,
	OrganizationStatus,
	ProjectStatus,
	setQueryTags,
} from "@meetploy/db";
import {
	createDiagnosticMiddleware,
	createPlatformMetricsMiddleware,
} from "@meetploy/instrumentation";
import {
	createRequestObservabilityMiddleware,
	createTracingMiddleware,
	initializeInstrumentation,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { startCronPolling } from "./cron-polling.js";
import { createNextjsCacheService } from "./nextjs-cache-service.js";
import { startQueuePolling } from "./queue-polling.js";
import { cacheRoutes, startCacheSweeper } from "./routes/cache.js";
import { fsRoutes } from "./routes/fs.js";
import { NEXTJS_CACHE_RUNTIME_ROUTE } from "./routes/nextjs-cache.js";
import { queueRoutes } from "./routes/queue.js";
import { stateRoutes } from "./routes/state.js";
import { timerRoutes } from "./routes/timer.js";
import { workflowRoutes } from "./routes/workflow.js";
import {
	applyRuntimeResourceScope,
	extractRuntimeAction,
	resolveRuntimeDeploymentHost,
} from "./runtime-scope.js";
import {
	createShutdown,
	resolveDrainSeconds,
	trackOpenCalls,
} from "./shutdown.js";
import { startStateSweeper } from "./state-sweeper.js";
import { startTimerPolling } from "./timer-polling.js";
import {
	releaseWorkflowExecutions,
	startWorkflowPolling,
} from "./workflow-polling.js";

import type { Server } from "node:http";

const app = new Hono();

app.use("*", createPlatformMetricsMiddleware());
app.use("*", createDiagnosticMiddleware("broker"));
setQueryTags({ application: "broker", framework: "drizzle", db_driver: "pg" });
const sdk = initializeInstrumentation({
	serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-broker",
	projectId: process.env.GOOGLE_CLOUD_PROJECT,
	requestLogs: {},
});

app.use(
	"*",
	createTracingMiddleware({
		serviceName: "ploy-broker",
		ignoredPaths: ["/"],
	}),
);
app.use("*", createRequestObservabilityMiddleware());

const runtimeActions: Record<string, Set<string>> = {
	cache: new Set(["get", "set", "delete"]),
	state: new Set([
		"get",
		"get-with-metadata",
		"set",
		"delete",
		"update",
		"list",
	]),
	fs: new Set(["put", "get", "delete", "list"]),
	queue: new Set(["send", "batch-send"]),
	workflow: new Set([
		"trigger",
		"status",
		"cancel",
		"step/start",
		"step/retry",
		"step/complete",
		"step/fail",
		"complete",
		"fail",
	]),
	timer: new Set(["set", "get", "delete"]),
};

const runtimeResourceFields: Record<string, { id: string; name: string }> = {
	cache: { id: "cacheId", name: "cacheName" },
	state: { id: "stateId", name: "stateName" },
	fs: { id: "fsId", name: "fsName" },
	queue: { id: "queueId", name: "queueName" },
	workflow: { id: "workflowId", name: "workflowName" },
	timer: { id: "timerId", name: "timerName" },
};

// A soft-deleted project or organization keeps its rows until cleanup; its
// workers must lose access to their resources immediately.
async function findActiveRuntimeProject(
	organizationId: string,
	projectId: string,
) {
	return await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId,
			status: ProjectStatus.ACTIVE,
			organization: { status: OrganizationStatus.ACTIVE },
		},
		columns: { deploymentUrl: true },
	});
}

async function existingOrganizationIds(ids: string[]): Promise<Set<string>> {
	const organizations = await db.query.organization.findMany({
		where: { id: { in: ids } },
		columns: { id: true },
	});
	return new Set(organizations.map(({ id }) => id));
}

async function runtimeDeploymentExists(
	deploymentId: string,
	projectId: string,
): Promise<boolean> {
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true },
	});
	return deployment !== undefined;
}

// Health check
app.get("/", (c) => c.text("Broker Service OK"));

// Projects (of an active organization) that are still active, from a batch of
// ids. The ISR sweeper deletes the cache keys of every other project.
async function activeProjectIds(projectIds: string[]): Promise<Set<string>> {
	const active = new Set<string>();
	for (let index = 0; index < projectIds.length; index += 500) {
		const projects = await db.query.project.findMany({
			where: {
				id: { in: projectIds.slice(index, index + 500) },
				status: ProjectStatus.ACTIVE,
				organization: { status: OrganizationStatus.ACTIVE },
			},
			columns: { id: true },
		});
		for (const project of projects) {
			active.add(project.id);
		}
	}
	return active;
}

// The Next.js ISR cache runs on its own Redis client and answers failures with
// a JSON miss, so it is registered ahead of the generic runtime route. The
// client connects, and the sweeper starts, on the first ISR request.
const nextjsCache = createNextjsCacheService({
	checkScope: async (scope) =>
		(await findActiveRuntimeProject(scope.organizationId, scope.projectId)) !==
			undefined &&
		(await runtimeDeploymentExists(scope.deploymentId, scope.projectId)),
	activeProjects: activeProjectIds,
});
app.post(NEXTJS_CACHE_RUNTIME_ROUTE, nextjsCache.handler);

app.all(
	"/runtime/:organizationId/:projectId/:deploymentId/:resourceType/:resourceId/:resourceName/*",
	async (c) => {
		const resourceType = c.req.param("resourceType");
		const action = extractRuntimeAction(new URL(c.req.url).pathname);
		const fields = runtimeResourceFields[resourceType];
		if (!fields || !action || !runtimeActions[resourceType]?.has(action)) {
			return c.json(
				{ success: false, error: "Unsupported runtime operation" },
				404,
			);
		}

		let payload: Record<string, unknown> = {};
		if (c.req.method !== "GET" && c.req.method !== "HEAD") {
			payload = await c.req.json<Record<string, unknown>>();
		}

		const projectId = c.req.param("projectId");
		if (resourceType === "workflow" && action !== "trigger") {
			const executionId = payload.executionId;
			if (typeof executionId !== "string") {
				return c.json(
					{ success: false, error: "Missing workflow execution ID" },
					400,
				);
			}
			const execution = await db.query.workflowExecution.findFirst({
				where: {
					id: executionId,
					workflowId: c.req.param("resourceId"),
				},
				columns: { id: true },
			});
			if (!execution) {
				return c.json(
					{ success: false, error: "Workflow execution not found" },
					404,
				);
			}
		}

		const project = await findActiveRuntimeProject(
			c.req.param("organizationId"),
			projectId,
		);
		if (!project) {
			return c.json({ success: false, error: "Project not found" }, 404);
		}
		if (
			!(await runtimeDeploymentExists(c.req.param("deploymentId"), projectId))
		) {
			return c.json({ success: false, error: "Deployment not found" }, 404);
		}

		const trustedPayload = applyRuntimeResourceScope(payload, {
			organizationId: c.req.param("organizationId"),
			projectId,
			deploymentId: c.req.param("deploymentId"),
			deploymentHost: resolveRuntimeDeploymentHost(
				c.req.header("X-Ploy-Runtime-Host"),
				project.deploymentUrl,
			),
			resourceId: c.req.param("resourceId"),
			resourceName: c.req.param("resourceName"),
			resourceIdField: fields.id,
			resourceNameField: fields.name,
		});

		const url = new URL(c.req.url);
		url.pathname = `/${resourceType}/${action}`;
		const headers = new Headers(c.req.raw.headers);
		headers.set("Content-Type", "application/json");
		headers.delete("Content-Length");

		return await app.fetch(
			new Request(url, {
				method: c.req.method,
				headers,
				body:
					c.req.method === "GET" || c.req.method === "HEAD"
						? undefined
						: JSON.stringify(trustedPayload),
			}),
		);
	},
);

// Mount routes
app.route("/cache", cacheRoutes);
// Each step of a sweep is complete in itself, so shutdown need not wait for it.
startCacheSweeper(existingOrganizationIds);
startStateSweeper();
app.route("/state", stateRoutes);
app.route("/fs", fsRoutes);
app.route("/queue", queueRoutes);
app.route("/workflow", workflowRoutes);
app.route("/timer", timerRoutes);

// Set where the next broker starts before this one stops.
const drainSeconds = resolveDrainSeconds(process.env);
const otherBrokers = drainSeconds > 0;

// Start background polling and capture cleanup functions
const cleanupWorkflowPolling = startWorkflowPolling({ otherBrokers });
const cleanupQueuePolling = startQueuePolling();
const cleanupCronPolling = startCronPolling({ otherBrokers });
const cleanupTimerPolling = startTimerPolling();
const cleanupNextjsCacheSweeper = nextjsCache.startSweeper();

const port = Number(process.env.PORT) || 4005;
const hostname = process.env.HOST ?? "127.0.0.1";
logger.info("Broker service starting", { hostname, port });

const server = serve({
	hostname,
	port,
	// A handler that computes cannot see that a connection was closed and would
	// send its next call on it. So this outlasts the time a handler is busy; a
	// handler that is not closes unused connections itself, after 5 seconds.
	serverOptions: { keepAliveTimeout: 65_000 },
	fetch: app.fetch,
});

const shutdown = createShutdown({
	drainSeconds,
	calls: trackOpenCalls(server as Server),
	stopWork: (options) =>
		Promise.all([
			cleanupWorkflowPolling(),
			cleanupQueuePolling(options),
			cleanupCronPolling(options),
			cleanupTimerPolling(options),
			cleanupNextjsCacheSweeper(),
		]),
	releaseWork: () => releaseWorkflowExecutions({ otherBrokers }),
	async finish() {
		nextjsCache.redis?.disconnect();
		await shutdownInstrumentation(sdk);
	},
	exit: (code) => process.exit(code),
});

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
