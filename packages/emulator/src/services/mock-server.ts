import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { loadEnvVars } from "@/config/env.js";
import {
	DEFAULT_STEP_TIMEOUT_S,
	DEFAULT_WORKFLOW_TIMEOUT_S,
	getFileStorageMaxObjectSize,
	getFileStorageName,
	getWorkflowName,
	getWorkflowStepTimeout,
	getWorkflowTimeout,
} from "@/config/ploy-config.js";
import { seedAuthSettings } from "@/utils/auth-settings.js";
import { getDataDir } from "@/utils/paths.js";

import { createSandboxRoutes } from "@meetploy/sandbox-core";
import {
	FS_SIGNED_URL_PATH,
	resolveFsMaxObjectSize,
	type FsObjectStore,
} from "@meetploy/shared";

import { createEmulatorAuthRoutes } from "./auth-service.js";
import { createCacheHandlers } from "./cache-service.js";
import { createCronScheduler, type CronScheduler } from "./cron-service.js";
import { createDashboardRoutes } from "./dashboard-routes.js";
import { createDbHandler } from "./db-service.js";
import { createEmulatorEmailRoutes } from "./email-service.js";
import { createFsRoutes } from "./fs-service.js";
import { localOnly } from "./local-only.js";
import { createQueueHandlers } from "./queue-service.js";
import { createEmulatorSandboxManager } from "./sandbox-service.js";
import { createStateHandlers } from "./state-service.js";
import { createTimerHandlers } from "./timer-service.js";
import {
	createWorkflowDispatcher,
	createWorkflowHandlers,
	DEFAULT_STALL_TIMEOUT_S,
	startStalledWorkflowRecovery,
	startWorkflowResumePolling,
	startWorkflowTimeoutEnforcement,
} from "./workflow-service.js";

import type { PloyConfig, WorkflowBindingValue } from "@/config/ploy-config.js";
import type { DatabaseManager } from "@/utils/sqlite.js";

export interface MockServer {
	port: number;
	close: () => Promise<void>;
	/**
	 * Start the cron schedulers for projects that dispatch triggers over HTTP
	 * (Next.js apps). Called once the dev servers are reachable so the first
	 * tick isn't delivered into a port nothing is listening on yet. No-op when
	 * no project declares `cron` with a cron dispatch target, and idempotent.
	 *
	 * In workspace mode, pass the names of the projects to schedule; omitting
	 * them schedules every project that has a cron dispatch target.
	 */
	startCrons: (projectNames?: string[]) => void;
	/**
	 * Update the dev AI binding creds forwarded into sandbox containers. The
	 * workspace orchestrator starts the shared server before the per-project
	 * emulators that resolve those creds, so it pushes them in afterwards.
	 */
	setSandboxAi: (ai: { url?: string; token?: string }) => void;
}

export const DEFAULT_MOCK_SERVER_PORT = 4003;

export interface MockServerProject {
	name: string;
	dir: string;
	config: PloyConfig;
	workerUrl?: string;
	/**
	 * Cron dispatch target for projects whose dev server exposes the Ploy
	 * handler route rather than a worker URL (Next.js apps).
	 */
	cronWorkerUrl?: string;
}

export interface MockServerOptions {
	workerUrl?: string;
	/**
	 * Cron dispatch target for a single-project server whose worker is not
	 * directly dispatchable — a Next.js dev server's /ploy-handler route.
	 */
	cronWorkerUrl?: string;
	port?: number;
	/** Accept requests from other machines; only when the developer chose a non-local host. */
	allowRemote?: boolean;
	dashboardEnabled?: boolean;
	/**
	 * Workspace projects served by this mock server. When provided, the
	 * server enables handler groups based on the union of all project
	 * configs and the dashboard exposes a per-project view.
	 */
	workspace?: MockServerProject[];
	/**
	 * Override the data directory used for resource-level storage (e.g., fs
	 * files). Defaults to `<cwd>/.ploy`.
	 */
	dataDir?: string;
	/**
	 * Dev AI binding creds (same as the worker AI binding) forwarded into
	 * sandbox containers so agents reach the Ploy AI gateway.
	 */
	sandboxAi?: { url?: string; token?: string };
}

/**
 * Builds a single `PloyConfig` covering all workspace projects. When two
 * projects map the same binding name to different resource names the
 * **first** project's mapping wins, so the dashboard's unprefixed routes
 * stay deterministic. Per-project unambiguous access is via
 * `/api/projects/:project/...`.
 */
function unionConfigs(projects: MockServerProject[]): PloyConfig {
	const merged: PloyConfig = {};

	function mergeFirstWins<V>(
		current: Record<string, V> | undefined,
		incoming: Record<string, V> | undefined,
	): Record<string, V> | undefined {
		if (!incoming) {
			return current;
		}
		const target = current ?? ({} as Record<string, V>);
		for (const [key, value] of Object.entries(incoming)) {
			if (target[key] === undefined) {
				target[key] = value;
			}
		}
		return target;
	}

	for (const project of projects) {
		const c = project.config;
		merged.db = mergeFirstWins(merged.db, c.db);
		merged.queue = mergeFirstWins(merged.queue, c.queue);
		merged.cache = mergeFirstWins(merged.cache, c.cache);
		merged.state = mergeFirstWins(merged.state, c.state);
		merged.fs = mergeFirstWins(merged.fs, c.fs);
		merged.sandbox = mergeFirstWins(merged.sandbox, c.sandbox);
		merged.cron = mergeFirstWins(merged.cron, c.cron);
		merged.timer = mergeFirstWins(merged.timer, c.timer);
		merged.workflow = mergeFirstWins<WorkflowBindingValue>(
			merged.workflow,
			c.workflow,
		);
		if (c.auth && !merged.auth) {
			merged.auth = c.auth;
		}
		if (c.email && !merged.email) {
			merged.email = c.email;
		}
	}
	return merged;
}

export async function startMockServer(
	dbManager: DatabaseManager,
	config: PloyConfig,
	options: MockServerOptions = {},
): Promise<MockServer> {
	const workspace = options.workspace;
	const effectiveConfig = workspace ? unionConfigs(workspace) : config;
	const app = new Hono();
	app.use("*", localOnly({ allowRemote: options.allowRemote }));

	if (effectiveConfig.db) {
		const dbHandler = createDbHandler(dbManager.getDatabase);
		app.post("/db", dbHandler);
	}

	if (effectiveConfig.queue) {
		const queueHandlers = createQueueHandlers(dbManager.emulatorDb);
		app.post("/queue/send", queueHandlers.sendHandler);
		app.post("/queue/batch-send", queueHandlers.batchSendHandler);
		app.post("/queue/receive", queueHandlers.receiveHandler);
		app.post("/queue/ack", queueHandlers.ackHandler);
		app.post("/queue/retry", queueHandlers.retryHandler);
	}

	let stalledRecoveryInterval: NodeJS.Timeout | undefined;
	let timeoutEnforcementInterval: NodeJS.Timeout | undefined;
	let resumePollingInterval: NodeJS.Timeout | undefined;
	if (effectiveConfig.workflow) {
		const workflowDispatcher = createWorkflowDispatcher(
			dbManager.emulatorDb,
			options.workerUrl,
		);
		const workflowHandlers = createWorkflowHandlers(
			dbManager.emulatorDb,
			workflowDispatcher,
		);
		app.post("/workflow/trigger", workflowHandlers.triggerHandler);
		app.post("/workflow/status", workflowHandlers.statusHandler);
		app.post("/workflow/cancel", workflowHandlers.cancelHandler);
		app.post("/workflow/step/start", workflowHandlers.stepStartHandler);
		app.post("/workflow/step/retry", workflowHandlers.stepRetryHandler);
		app.post("/workflow/step/complete", workflowHandlers.stepCompleteHandler);
		app.post("/workflow/step/fail", workflowHandlers.stepFailHandler);
		app.post("/workflow/complete", workflowHandlers.completeHandler);
		app.post("/workflow/fail", workflowHandlers.failHandler);

		// Build per-workflow user-configurable timeouts from config
		const perWorkflow: Record<string, number> = {};
		const perWorkflowStep: Record<string, number> = {};
		for (const [, value] of Object.entries(effectiveConfig.workflow)) {
			const workflowName = getWorkflowName(value);
			const timeout = getWorkflowTimeout(value);
			const stepTimeout = getWorkflowStepTimeout(value);
			if (timeout !== undefined) {
				perWorkflow[workflowName] = timeout;
			}
			if (stepTimeout !== undefined) {
				perWorkflowStep[workflowName] = stepTimeout;
			}
		}

		// Enforce user-configurable workflow and step timeouts
		timeoutEnforcementInterval = startWorkflowTimeoutEnforcement(
			dbManager.emulatorDb,
			5000,
			{
				perWorkflow,
				perWorkflowStep,
				defaultTimeoutS: DEFAULT_WORKFLOW_TIMEOUT_S,
				defaultStepTimeoutS: DEFAULT_STEP_TIMEOUT_S,
			},
		);

		// Executions sleeping on step.sleep() resume once their sleep ends.
		resumePollingInterval = startWorkflowResumePolling(
			dbManager.emulatorDb,
			workflowDispatcher,
		);
		// Internal stall recovery — emergency fallback for killed workers
		stalledRecoveryInterval = startStalledWorkflowRecovery(
			dbManager.emulatorDb,
			workflowDispatcher,
			5000,
			DEFAULT_STALL_TIMEOUT_S,
		);
	}

	if (effectiveConfig.cache) {
		const cacheHandlers = createCacheHandlers(dbManager.emulatorDb);
		app.post("/cache/get", cacheHandlers.getHandler);
		app.post("/cache/set", cacheHandlers.setHandler);
		app.post("/cache/delete", cacheHandlers.deleteHandler);
	}

	if (effectiveConfig.state) {
		const stateHandlers = createStateHandlers(dbManager.emulatorDb);
		app.post("/state/get", stateHandlers.getHandler);
		app.post("/state/set", stateHandlers.setHandler);
		app.post("/state/delete", stateHandlers.deleteHandler);
		app.post("/state/update", stateHandlers.updateHandler);
		app.post("/state/list", stateHandlers.listHandler);
		app.post("/state/get-with-metadata", stateHandlers.getWithMetadataHandler);
	}

	let fileStore: ((fsName: string) => FsObjectStore) | undefined;
	if (effectiveConfig.fs) {
		const dataDir = options.dataDir ?? getDataDir(process.cwd());
		const maxObjectSizes = new Map<string, number>();
		for (const value of Object.values(effectiveConfig.fs)) {
			const name = getFileStorageName(value);
			if (!maxObjectSizes.has(name)) {
				maxObjectSizes.set(
					name,
					resolveFsMaxObjectSize(getFileStorageMaxObjectSize(value)),
				);
			}
		}
		const fsRoutes = createFsRoutes(
			dbManager.emulatorDb,
			dataDir,
			maxObjectSizes,
		);
		fileStore = fsRoutes.storeFor;
		app.all("/fs/:fsName/*", fsRoutes.bindingHandler);
		app.all(`${FS_SIGNED_URL_PATH}/*`, fsRoutes.signedHandler);
	}

	if (effectiveConfig.timer) {
		const timerHandlers = createTimerHandlers(dbManager.emulatorDb);
		app.post("/timer/set", timerHandlers.setHandler);
		app.post("/timer/get", timerHandlers.getHandler);
		app.post("/timer/delete", timerHandlers.deleteHandler);
	}

	if (effectiveConfig.auth) {
		seedAuthSettings(dbManager.emulatorDb, effectiveConfig.auth);
		// A Next.js app answers auth hooks on its /ploy-handler route.
		const authProject = workspace?.find((p) => p.config.auth);
		app.route(
			"/auth",
			createEmulatorAuthRoutes(
				dbManager.emulatorDb,
				{
					...loadEnvVars(process.cwd()),
					...process.env,
				},
				authProject?.workerUrl ??
					authProject?.cronWorkerUrl ??
					options.workerUrl ??
					options.cronWorkerUrl,
			),
		);
	}

	if (effectiveConfig.email) {
		app.route(
			"/email",
			createEmulatorEmailRoutes(dbManager.emulatorDb, effectiveConfig),
		);
	}

	// Docker-backed sandboxes, no Postgres — env.<binding>.get(id) works under
	// ploy dev. The same manager instance backs both the worker-facing routes and
	// the dashboard insights endpoint so they share live state.
	// Mutable so the workspace orchestrator can push per-project dev AI creds in
	// after each emulator resolves them. prepareLaunch reads this live per launch.
	const sandboxAi: { url?: string; token?: string } = { ...options.sandboxAi };
	const sandboxManager = effectiveConfig.sandbox
		? createEmulatorSandboxManager({ ai: sandboxAi })
		: undefined;
	if (sandboxManager) {
		app.route("/sandbox/v1/sandboxes", createSandboxRoutes(sandboxManager));
	}

	app.get("/health", (c) => c.json({ status: "ok" }));

	// Add dashboard routes (API + static files)
	if (options.dashboardEnabled !== false) {
		createDashboardRoutes(app, dbManager, effectiveConfig, {
			workspace,
			workerUrl: options.workerUrl,
			cronWorkerUrl: options.cronWorkerUrl,
			sandboxManager,
			fileStore,
		});
	}

	// Cron triggers for projects that are dispatched over HTTP rather than by
	// their own emulator (workerd projects run their own scheduler). Started
	// on demand via startCrons() so the first tick lands after the target dev
	// server is up.
	const cronSchedulers: CronScheduler[] = [];
	let cronsStarted = false;

	function cronTargets(
		projectNames?: string[],
	): { cron: Record<string, string>; url: string }[] {
		if (workspace) {
			const targets: { cron: Record<string, string>; url: string }[] = [];
			for (const project of workspace) {
				if (projectNames && !projectNames.includes(project.name)) {
					continue;
				}
				const url = project.cronWorkerUrl;
				const cron = project.config.cron;
				if (url && cron) {
					targets.push({ cron, url });
				}
			}
			return targets;
		}

		const url = options.cronWorkerUrl;
		const cron = effectiveConfig.cron;
		return url && cron ? [{ cron, url }] : [];
	}

	function startCrons(projectNames?: string[]): void {
		if (cronsStarted) {
			return;
		}
		cronsStarted = true;

		for (const target of cronTargets(projectNames)) {
			const scheduler = createCronScheduler(
				dbManager.emulatorDb,
				target.cron,
				target.url,
			);
			scheduler.start();
			cronSchedulers.push(scheduler);
		}
	}

	const serverPort = options.port ?? DEFAULT_MOCK_SERVER_PORT;

	return await new Promise((resolve) => {
		const server = serve(
			{
				fetch: app.fetch,
				port: serverPort,
			},
			(info) => {
				resolve({
					port: info.port,
					startCrons,
					setSandboxAi: (ai) => {
						sandboxAi.url = ai.url;
						sandboxAi.token = ai.token;
					},
					close: () =>
						new Promise<void>((res) => {
							if (stalledRecoveryInterval) {
								clearInterval(stalledRecoveryInterval);
							}
							if (timeoutEnforcementInterval) {
								clearInterval(timeoutEnforcementInterval);
							}
							if (resumePollingInterval) {
								clearInterval(resumePollingInterval);
							}
							for (const scheduler of cronSchedulers) {
								scheduler.stop();
							}
							server.close(() => {
								res();
							});
						}),
				});
			},
		);
	});
}
