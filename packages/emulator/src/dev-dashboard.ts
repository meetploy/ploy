/**
 * Development dashboard server for Next.js projects.
 *
 * Starts only the mock server with dashboard (without workerd)
 * for use alongside `next dev`.
 */

import { readPloyConfig, type PloyConfig } from "./config/ploy-config.js";
import { startMockServer } from "./services/mock-server.js";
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
	const dbManager = await initializeDatabases(projectDir);
	logger.debug("Initialized databases", verbose);

	// Start mock server with dashboard enabled
	const mockServer = await startMockServer(dbManager, config, {
		port,
		dashboardEnabled: true,
	});

	logger.debug(
		`Mock server started on port ${String(mockServer.port)}`,
		verbose,
	);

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
			await mockServer.close();
			dbManager.close();
			logger.log("Dashboard stopped");
		},
	};
}
