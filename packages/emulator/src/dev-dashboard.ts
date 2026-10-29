/**
 * Development dashboard server for Next.js projects.
 *
 * Starts only the mock server with dashboard (without workerd)
 * for use alongside `next dev`.
 */

import { dirname, resolve } from "node:path";

import { readPloyConfig, type PloyConfig } from "./config/ploy-config.js";
import { startMockServer } from "./services/mock-server.js";
import * as logger from "./utils/logger.js";
import { ensureDataDir } from "./utils/paths.js";
import {
	applyProjectDbMigrations,
	initializeDatabases,
} from "./utils/sqlite.js";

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
	 * Where cron triggers and test emails are delivered. A Next.js dev server
	 * receives them on its /ploy-handler route, which dispatches to the
	 * project's `scheduled` and `email` handlers. Without it, declared cron
	 * triggers never fire locally.
	 */
	cronWorkerUrl?: string;
}

export interface DevDashboard {
	/** The port the dashboard is running on */
	port: number;
	/** Whether the project declares any cron triggers */
	hasCrons: boolean;
	/** Start the cron schedulers, once the dev server is reachable */
	startCrons: () => void;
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

	// Apply user-defined DB migrations so the dev database has the project's
	// tables — matching the standalone worker emulator. Without this, projects
	// that rely on migrations (rather than creating tables at runtime) would hit
	// "no such table" errors against the dev database.
	try {
		applyProjectDbMigrations(
			projectDir,
			config,
			dbManager,
			dirname(resolve(projectDir, configPath)),
		);
		logger.debug("Applied DB migrations", verbose);
	} catch (error) {
		logger.error(`Failed to apply DB migrations: ${String(error)}`);
		throw error;
	}

	// Start mock server with dashboard enabled
	const mockServer = await startMockServer(dbManager, config, {
		port,
		dashboardEnabled: true,
		cronWorkerUrl: options.cronWorkerUrl,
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
	if (config.cron) {
		logger.log(`  Cron triggers: ${Object.keys(config.cron).join(", ")}`);
		if (!options.cronWorkerUrl) {
			logger.log(
				"  Cron triggers have no dispatch target and will not fire locally",
			);
		}
	}

	return {
		port: mockServer.port,
		hasCrons: Object.keys(config.cron ?? {}).length > 0,
		startCrons: mockServer.startCrons,
		close: async () => {
			await mockServer.close();
			dbManager.close();
			logger.log("Dashboard stopped");
		},
	};
}
