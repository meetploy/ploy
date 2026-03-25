/**
 * Development mode support for Next.js integration.
 *
 * Provides initPloyForDev() which starts the emulator
 * and sets up DB clients that proxy to it for development with `next dev`.
 */

import { createAiBinding } from "./ai-binding.js";
import { readPloyConfig, type PloyConfig } from "./config/ploy-config.js";
import { resolveDevAiBindings } from "./dev-ai.js";
import { startMockServer, type MockServer } from "./services/mock-server.js";
import { ensureDataDir } from "./utils/paths.js";
import { initializeDatabases, type DatabaseManager } from "./utils/sqlite.js";

import type {
	Database,
	DBPreparedStatement,
	DBResult,
	PloyAuth,
	PloyUser,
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
	[key: string]: unknown;
}

interface PloyContext {
	env: PloyEnv;
	cf?: undefined;
	ctx?: undefined;
}

/**
 * Create a mock Database for local development.
 * Proxies requests to the emulator's mock server.
 */
function createDevDB(databaseId: string, apiUrl: string): Database {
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
		prepare(query: string): DBPreparedStatement {
			let boundParams: unknown[] = [];
			const stmt: DBPreparedStatement = {
				bind(...values: unknown[]) {
					boundParams = values;
					return stmt;
				},
				async run<T = unknown>(): Promise<DBResult<T>> {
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
					return (await response.json()) as DBResult<T>;
				},
				async all<T = unknown>(): Promise<DBResult<T>> {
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
		async exec(query: string): Promise<DBResult> {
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
			return (await response.json()) as DBResult;
		},
		async batch<T = unknown>(
			statements: DBPreparedStatement[],
		): Promise<DBResult<T>[]> {
			const stmts = statements.map((s) => {
				const data = (s as { __db_data?: unknown }).__db_data;
				return data ?? s;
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
			return (await response.json()) as DBResult<T>[];
		},
	};
}

/**
 * Create a mock PloyAuth binding for local development.
 * Proxies token verification to the emulator's mock server.
 */
function createDevPloyAuth(apiUrl: string): PloyAuth {
	return {
		async getUser(token: string): Promise<PloyUser | null> {
			try {
				const response = await fetch(`${apiUrl}/auth/me`, {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});

				if (!response.ok) {
					return null;
				}

				const data = (await response.json()) as { user: PloyUser };
				return data.user;
			} catch {
				return null;
			}
		},
		async verifyToken(token: string): Promise<boolean> {
			try {
				const response = await fetch(`${apiUrl}/auth/me`, {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});
				return response.ok;
			} catch {
				return false;
			}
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
 * This starts the emulator's mock server and creates DB clients that proxy to it.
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
	try {
		// Check if running under `pnpm ploy dev` which manages its own mock server
		const cliMockServerUrl = process.env.PLOY_MOCK_SERVER_URL;
		if (cliMockServerUrl) {
			// When running under `ploy dev`, the CLI already started the mock server.
			// We just need to set up the DB clients to point to it.
			const configPath = config?.configPath ?? "./ploy.yaml";
			const projectDir = process.cwd();

			let ployConfig: PloyConfig;
			try {
				ployConfig = readPloyConfig(projectDir, configPath);
			} catch {
				if (config?.bindings?.db) {
					ployConfig = { db: config.bindings.db };
				} else {
					return;
				}
			}

			if (config?.bindings?.db) {
				ployConfig = { ...ployConfig, db: config.bindings.db };
			}

			const hasDbBindings =
				ployConfig.db && Object.keys(ployConfig.db).length > 0;
			const hasAuthConfig = !!ployConfig.auth;
			const devAiEnvVars = await resolveDevAiBindings(projectDir, ployConfig);
			const hasAiConfig = Object.keys(devAiEnvVars).length > 0;

			if (!hasDbBindings && !hasAuthConfig && !hasAiConfig) {
				return;
			}

			// Build env object with mock bindings pointing to CLI's mock server
			const env: PloyEnv = {};
			if (hasDbBindings && ployConfig.db) {
				for (const [bindingName, databaseId] of Object.entries(ployConfig.db)) {
					env[bindingName] = createDevDB(String(databaseId), cliMockServerUrl);
				}
			}

			// Add PLOY_AUTH binding if auth is configured
			if (hasAuthConfig) {
				env.PLOY_AUTH = createDevPloyAuth(cliMockServerUrl);
			}
			if (hasAiConfig) {
				env.AI = createAiBinding(
					devAiEnvVars.PLOY_AI_URL,
					devAiEnvVars.PLOY_AI_TOKEN,
				);
				env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
				env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
				process.env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
				process.env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
			}

			// Store context globally
			const context: PloyContext = { env, cf: undefined, ctx: undefined };
			(globalThis as Record<string, unknown>).__PLOY_DEV_CONTEXT__ = context;
			Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
				get() {
					return context;
				},
				configurable: true,
			});

			const bindingNames = Object.keys(env);
			const features: string[] = [];
			if (bindingNames.length > 0) {
				features.push(`bindings: ${bindingNames.join(", ")}`);
			}
			if (hasAuthConfig) {
				features.push("auth");
			}
			// eslint-disable-next-line no-console
			console.log(
				`[Ploy] Using CLI mock server at ${cliMockServerUrl} (${features.join(", ")})`,
			);
			return;
		}

		const configPath = config?.configPath ?? "./ploy.yaml";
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

		// Check if we have any bindings that need the mock server
		const hasDbBindings =
			ployConfig.db && Object.keys(ployConfig.db).length > 0;
		const hasAuthConfig = !!ployConfig.auth;
		const devAiEnvVars = await resolveDevAiBindings(projectDir, ployConfig);
		const hasAiConfig = Object.keys(devAiEnvVars).length > 0;

		if (!hasDbBindings && !hasAuthConfig && !hasAiConfig) {
			return;
		}

		// Ensure data directory exists for SQLite databases
		ensureDataDir(projectDir);

		// Initialize SQLite databases
		dbManager = initializeDatabases(projectDir);

		// Start mock server
		mockServer = await startMockServer(dbManager, ployConfig, {});

		const apiUrl = `http://localhost:${String(mockServer.port)}`;

		// Build env object with mock bindings
		const env: PloyEnv = {};

		if (hasDbBindings && ployConfig.db) {
			for (const [bindingName, databaseId] of Object.entries(ployConfig.db)) {
				env[bindingName] = createDevDB(String(databaseId), apiUrl);
			}
		}

		// Add PLOY_AUTH binding if auth is configured
		if (hasAuthConfig) {
			env.PLOY_AUTH = createDevPloyAuth(apiUrl);
			// Also set auth URL for client-side auth provider in development
			process.env.NEXT_PUBLIC_PLOY_AUTH_URL = `${apiUrl}/auth`;
		}
		if (hasAiConfig) {
			env.AI = createAiBinding(
				devAiEnvVars.PLOY_AI_URL,
				devAiEnvVars.PLOY_AI_TOKEN,
			);
			env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
			env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
			process.env.PLOY_AI_URL = devAiEnvVars.PLOY_AI_URL;
			process.env.PLOY_AI_TOKEN = devAiEnvVars.PLOY_AI_TOKEN;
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
		const features: string[] = [];
		if (bindingNames.length > 0) {
			features.push(`bindings: ${bindingNames.join(", ")}`);
		}
		if (hasAuthConfig) {
			features.push("auth");
		}
		// eslint-disable-next-line no-console
		console.log(
			`[Ploy] Development context initialized with ${features.join(", ")}`,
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

		process.on("SIGINT", () => {
			void cleanup().then(() => {
				process.exit(0);
			});
		});

		process.on("SIGTERM", () => {
			void cleanup().then(() => {
				process.exit(0);
			});
		});
	} catch (error) {
		(globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__ = false;
		throw error;
	}
}
