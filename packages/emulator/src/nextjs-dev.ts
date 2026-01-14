/**
 * Development mode support for Next.js integration.
 *
 * Provides initPloyForDev() which starts the emulator's mock server
 * and sets up D1 clients that proxy to it for development with `next dev`.
 */

import { readPloyConfig, type PloyConfig } from "./config/ploy-config.js";
import { startMockServer, type MockServer } from "./services/mock-server.js";
import { ensureDataDir } from "./utils/paths.js";
import { initializeDatabases, type DatabaseManager } from "./utils/sqlite.js";

import type {
	D1Database,
	D1PreparedStatement,
	D1Result,
} from "@meetploy/types";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");

/**
 * Configuration for initPloyForDev.
 */
export interface PloyDevConfig {
	/**
	 * Path to ploy.yaml configuration.
	 * @default "./ploy.yaml"
	 */
	configPath?: string;
	/**
	 * Manual binding configuration.
	 * If provided, takes precedence over ploy.yaml.
	 */
	bindings?: {
		/** Map of binding name to database ID */
		db?: Record<string, string>;
	};
}

interface PloyEnv {
	[key: string]: D1Database | unknown;
}

interface PloyContext {
	env: PloyEnv;
	cf?: undefined;
	ctx?: undefined;
}

/**
 * Create a mock D1Database for local development.
 * Proxies requests to the emulator's mock server.
 */
function createDevD1(databaseId: string, apiUrl: string): D1Database {
	return {
		async dump(): Promise<ArrayBuffer> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "dump",
				}),
			});
			if (!response.ok) {
				throw new Error(`DB dump failed: ${await response.text()}`);
			}
			return await response.arrayBuffer();
		},
		prepare(query: string): D1PreparedStatement {
			let boundParams: unknown[] = [];
			const stmt: D1PreparedStatement = {
				bind(...values: unknown[]) {
					boundParams = values;
					return stmt;
				},
				async run<T = unknown>(): Promise<D1Result<T>> {
					const response = await fetch(`${apiUrl}/db`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							databaseId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});
					if (!response.ok) {
						throw new Error(`DB query failed: ${await response.text()}`);
					}
					return (await response.json()) as D1Result<T>;
				},
				async all<T = unknown>(): Promise<D1Result<T>> {
					return await stmt.run<T>();
				},
				async first<T = unknown>(colName?: string): Promise<T | null> {
					const result = await stmt.run<Record<string, unknown>>();
					if (result.results.length === 0) {
						return null;
					}
					const firstRow = result.results[0];
					if (colName) {
						return (firstRow[colName] as T) ?? null;
					}
					return firstRow as T;
				},
				async raw<T = unknown>(): Promise<T[][]> {
					const result = await stmt.run<Record<string, unknown>>();
					if (result.results.length === 0) {
						return [];
					}
					const keys = Object.keys(result.results[0]);
					return result.results.map((row: Record<string, unknown>) =>
						keys.map((k) => row[k]),
					) as T[][];
				},
			};
			return stmt;
		},
		async exec(query: string): Promise<D1Result> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "exec",
					query,
				}),
			});
			if (!response.ok) {
				throw new Error(`DB exec failed: ${await response.text()}`);
			}
			return (await response.json()) as D1Result;
		},
		async batch<T = unknown>(
			statements: D1PreparedStatement[],
		): Promise<D1Result<T>[]> {
			const stmts = statements.map((s) => {
				const data = (s as { __db_data?: unknown }).__db_data;
				return data || s;
			});
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "batch",
					statements: stmts,
				}),
			});
			if (!response.ok) {
				throw new Error(`DB batch failed: ${await response.text()}`);
			}
			return (await response.json()) as D1Result<T>[];
		},
	};
}

// Store mock server and db manager for cleanup
let mockServer: MockServer | null = null;
let dbManager: DatabaseManager | null = null;

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Call this in your next.config.ts to enable DB bindings during development.
 * This starts the emulator's mock server and creates D1 clients that proxy to it.
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import type { NextConfig } from "next";
 * import { initPloyForDev } from "@meetploy/cli";
 *
 * if (process.env.NODE_ENV === "development") {
 *   await initPloyForDev();
 * }
 *
 * const nextConfig: NextConfig = {
 *   // your config...
 * };
 *
 * export default nextConfig;
 * ```
 */
export async function initPloyForDev(config?: PloyDevConfig): Promise<void> {
	// Only run in development
	if (process.env.NODE_ENV !== "development") {
		return;
	}

	// Check if already initialized
	if ((globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__) {
		return;
	}
	(globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__ = true;

	const configPath = config?.configPath || "./ploy.yaml";
	const projectDir = process.cwd();

	// Read ploy.yaml config or use manual bindings
	let ployConfig: PloyConfig;
	try {
		ployConfig = readPloyConfig(projectDir, configPath);
	} catch {
		// If no config file, check for manual bindings
		if (config?.bindings?.db) {
			ployConfig = { db: config.bindings.db };
		} else {
			// No config found, nothing to set up
			return;
		}
	}

	// Override with manual bindings if provided
	if (config?.bindings?.db) {
		ployConfig = { ...ployConfig, db: config.bindings.db };
	}

	// If no db bindings, nothing to do
	if (!ployConfig.db || Object.keys(ployConfig.db).length === 0) {
		return;
	}

	// Ensure data directory exists for SQLite databases
	ensureDataDir(projectDir);

	// Initialize SQLite databases
	dbManager = initializeDatabases(projectDir);

	// Start mock server
	mockServer = await startMockServer(dbManager, ployConfig, {});

	const apiUrl = `http://localhost:${mockServer.port}`;

	// Build env object with mock bindings
	const env: PloyEnv = {};

	for (const [bindingName, databaseId] of Object.entries(ployConfig.db)) {
		env[bindingName] = createDevD1(databaseId, apiUrl);
	}

	// Store context globally for sync access
	const context: PloyContext = {
		env,
		cf: undefined,
		ctx: undefined,
	};

	(globalThis as Record<string, unknown>).__PLOY_DEV_CONTEXT__ = context;

	// Also set up the symbol for consistency with production
	Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
		get() {
			return context;
		},
		configurable: true,
	});

	const bindingNames = Object.keys(env);
	// eslint-disable-next-line no-console
	console.log(
		`[Ploy] Development context initialized with bindings: ${bindingNames.join(", ")}`,
	);
	// eslint-disable-next-line no-console
	console.log(`[Ploy] Mock server running at ${apiUrl}`);

	// Set up cleanup on process exit
	const cleanup = async () => {
		if (mockServer) {
			await mockServer.close();
			mockServer = null;
		}
		if (dbManager) {
			dbManager.close();
			dbManager = null;
		}
	};

	process.on("exit", () => {
		// Sync cleanup on exit
		if (dbManager) {
			dbManager.close();
		}
	});

	process.on("SIGINT", async () => {
		await cleanup();
		process.exit(0);
	});

	process.on("SIGTERM", async () => {
		await cleanup();
		process.exit(0);
	});
}
