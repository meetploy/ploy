/**
 * Development dashboard server for Next.js projects.
 *
 * Starts only the mock server with dashboard (without workerd)
 * for use alongside `next dev`.
 */

import { readPloyConfig, type PloyConfig } from "./config/ploy-config.js";
import { startMockServer } from "./services/mock-server.js";
import {
	createQueueProcessor,
	type QueueProcessor,
} from "./services/queue-service.js";
import * as logger from "./utils/logger.js";
import { ensureDataDir } from "./utils/paths.js";
import { initializeDatabases } from "./utils/sqlite.js";

export interface DevDashboardOptions {
	/**
	 * Path to ploy.yaml configuration.
	 * @default "ploy.yaml"
	 */
	configPath?: string;
	/**
	 * Port for the dashboard/mock server.
	 * @default 4000
	 */
	port?: number;
	/**
	 * Enable verbose logging.
	 * @default false
	 */
	verbose?: boolean;
	/**
	 * URL to dispatch workflow executions and queue messages to.
	 * When set, the mock server will auto-dispatch workflow triggers
	 * and a queue processor will poll and deliver messages to this URL.
	 */
	workerUrl?: string;
}

export interface DevDashboard {
	/** The port the dashboard is running on */
	port: number;
	/** Close the dashboard server */
	close: () => Promise<void>;
}

/**
 * Start the development dashboard server for Next.js projects.
 *
 * This starts only the mock server with the dashboard UI,
 * without starting workerd. Use this alongside `next dev`.
 */
export async function startDevDashboard(
	options: DevDashboardOptions = {},
): Promise<DevDashboard> {
	const projectDir = process.cwd();
	const configPath = options.configPath ?? "ploy.yaml";
	const port = options.port ?? 4000;
	const verbose = options.verbose ?? false;

	logger.log("Starting Ploy development dashboard...");

	let config: PloyConfig;
	try {
		config = readPloyConfig(projectDir, configPath);
	} catch {
		// If no config, use empty config - dashboard will just show no bindings
		config = {};
	}

	logger.debug(`Loaded config: ${JSON.stringify(config)}`, verbose);

	// Ensure data directory exists for SQLite databases
	ensureDataDir(projectDir);

	// Initialize SQLite databases
	const dbManager = initializeDatabases(projectDir);
	logger.debug("Initialized databases", verbose);

	// Start mock server with dashboard enabled
	// Pass workerUrl so the mock server auto-dispatches workflow triggers
	const mockServer = await startMockServer(dbManager, config, {
		port,
		dashboardEnabled: true,
		workerUrl: options.workerUrl,
	});

	logger.debug(
		`Mock server started on port ${String(mockServer.port)}`,
		verbose,
	);

	// Start queue processor if queue bindings exist and a workerUrl is provided
	let queueProcessor: QueueProcessor | null = null;
	if (config.queue && options.workerUrl) {
		queueProcessor = createQueueProcessor(
			dbManager.emulatorDb,
			config.queue,
			options.workerUrl,
		);
		queueProcessor.start();
		logger.debug("Queue processor started", verbose);
	}

	// Log bindings info
	if (config.db) {
		logger.log(`  DB bindings: ${Object.keys(config.db).join(", ")}`);
	}
	if (config.queue) {
		logger.log(`  Queue bindings: ${Object.keys(config.queue).join(", ")}`);
	}
	if (config.workflow) {
		logger.log(
			`  Workflow bindings: ${Object.keys(config.workflow).join(", ")}`,
		);
	}

	return {
		port: mockServer.port,
		close: async () => {
			if (queueProcessor) {
				queueProcessor.stop();
			}
			await mockServer.close();
			dbManager.close();
			logger.log("Dashboard stopped");
		},
	};
}
