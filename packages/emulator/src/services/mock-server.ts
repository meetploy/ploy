import { serve } from "@hono/node-server";
import { Hono } from "hono";

import {
	DEFAULT_STEP_TIMEOUT_S,
	DEFAULT_WORKFLOW_TIMEOUT_S,
	getWorkflowName,
	getWorkflowStepTimeout,
	getWorkflowTimeout,
} from "@/config/ploy-config.js";
import { getDataDir } from "@/utils/paths.js";

import { createAuthHandlers } from "./auth-service.js";
import { createCacheHandlers } from "./cache-service.js";
import { createDashboardRoutes } from "./dashboard-routes.js";
import { createDbHandler } from "./db-service.js";
import { createFsHandlers } from "./fs-service.js";
import { createQueueHandlers } from "./queue-service.js";
import { createStateHandlers } from "./state-service.js";
import { createTimerHandlers } from "./timer-service.js";
import {
	createWorkflowHandlers,
	DEFAULT_STALL_TIMEOUT_S,
	startStalledWorkflowRecovery,
	startWorkflowTimeoutEnforcement,
} from "./workflow-service.js";

import type { PloyConfig } from "@/config/ploy-config.js";
import type { DatabaseManager } from "@/utils/sqlite.js";

export interface MockServer {
	port: number;
	close: () => Promise<void>;
}

export const DEFAULT_MOCK_SERVER_PORT = 4003;

export interface MockServerOptions {
	workerUrl?: string;
	port?: number;
	dashboardEnabled?: boolean;
}

export async function startMockServer(
	dbManager: DatabaseManager,
	config: PloyConfig,
	options: MockServerOptions = {},
): Promise<MockServer> {
	const app = new Hono();

	if (config.db) {
		const dbHandler = createDbHandler(dbManager.getDatabase);
		app.post("/db", dbHandler);
	}

	if (config.queue) {
		const queueHandlers = createQueueHandlers(dbManager.emulatorDb);
		app.post("/queue/send", queueHandlers.sendHandler);
		app.post("/queue/batch-send", queueHandlers.batchSendHandler);
		app.post("/queue/receive", queueHandlers.receiveHandler);
		app.post("/queue/ack", queueHandlers.ackHandler);
		app.post("/queue/retry", queueHandlers.retryHandler);
	}

	let stalledRecoveryInterval: NodeJS.Timeout | undefined;
	let timeoutEnforcementInterval: NodeJS.Timeout | undefined;
	if (config.workflow) {
		const workflowHandlers = createWorkflowHandlers(
			dbManager.emulatorDb,
			options.workerUrl,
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
		for (const [, value] of Object.entries(config.workflow)) {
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

		if (options.workerUrl) {
			// Internal stall recovery — emergency fallback for killed workers
			stalledRecoveryInterval = startStalledWorkflowRecovery(
				dbManager.emulatorDb,
				options.workerUrl,
				5000,
				DEFAULT_STALL_TIMEOUT_S,
			);
		}
	}

	if (config.cache) {
		const cacheHandlers = createCacheHandlers(dbManager.emulatorDb);
		app.post("/cache/get", cacheHandlers.getHandler);
		app.post("/cache/set", cacheHandlers.setHandler);
		app.post("/cache/delete", cacheHandlers.deleteHandler);
	}

	if (config.state) {
		const stateHandlers = createStateHandlers(dbManager.emulatorDb);
		app.post("/state/get", stateHandlers.getHandler);
		app.post("/state/set", stateHandlers.setHandler);
		app.post("/state/delete", stateHandlers.deleteHandler);
		app.post("/state/update", stateHandlers.updateHandler);
		app.post("/state/list", stateHandlers.listHandler);
		app.post("/state/get-with-metadata", stateHandlers.getWithMetadataHandler);
	}

	if (config.fs) {
		const dataDir = getDataDir(process.cwd());
		const fsHandlers = createFsHandlers(dbManager.emulatorDb, dataDir);
		app.post("/fs/put", fsHandlers.putHandler);
		app.post("/fs/get", fsHandlers.getHandler);
		app.post("/fs/delete", fsHandlers.deleteHandler);
		app.post("/fs/list", fsHandlers.listHandler);
	}

	if (config.timer) {
		const timerHandlers = createTimerHandlers(dbManager.emulatorDb);
		app.post("/timer/set", timerHandlers.setHandler);
		app.post("/timer/get", timerHandlers.getHandler);
		app.post("/timer/delete", timerHandlers.deleteHandler);
	}

	if (config.auth) {
		const authHandlers = createAuthHandlers(dbManager.emulatorDb);
		app.post("/auth/signup", authHandlers.signupHandler);
		app.post("/auth/signin", authHandlers.signinHandler);
		app.get("/auth/me", authHandlers.meHandler);
		app.post("/auth/signout", authHandlers.signoutHandler);
	}

	app.get("/health", (c) => c.json({ status: "ok" }));

	// Add dashboard routes (API + static files)
	if (options.dashboardEnabled !== false) {
		createDashboardRoutes(app, dbManager, config);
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
					close: () =>
						new Promise<void>((res) => {
							if (stalledRecoveryInterval) {
								clearInterval(stalledRecoveryInterval);
							}
							if (timeoutEnforcementInterval) {
								clearInterval(timeoutEnforcementInterval);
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
