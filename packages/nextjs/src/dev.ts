/**
 * Development mode support for Ploy Next.js integration.
 *
 * Provides initPloyForDev() which sets up mock D1 clients that proxy
 * to the local Ploy API for development with `next dev`.
 */

import type { PloyContext, PloyDevConfig, PloyEnv } from "./types.js";
import type {
	D1Database,
	D1PreparedStatement,
	D1Result,
	PloyAuth,
	PloyUser,
} from "@meetploy/types";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");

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
					return result.results.map((row) => keys.map((k) => row[k]) as T[]);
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

/**
 * Parse ploy.yaml to extract binding configuration.
 */
async function parseBindingsFromConfig(
	configPath: string,
): Promise<PloyDevConfig["bindings"] & { auth?: boolean }> {
	try {
		// Dynamic imports to avoid bundling in production
		const fs = await import("node:fs/promises");
		const path = await import("node:path");

		const resolvedPath = path.resolve(process.cwd(), configPath);
		const content = await fs.readFile(resolvedPath, "utf-8");

		// Check for auth config
		const hasAuth = /^auth:\s*\n/m.test(content);

		// Simple YAML parsing for db bindings
		// Format expected:
		// db:
		//   DB: database-id-here
		const dbMatch = content.match(/^db:\s*\n((?:\s+\w+:\s*.+\n?)+)/m);
		if (!dbMatch) {
			return { db: {}, auth: hasAuth };
		}

		const dbBindings: Record<string, string> = {};
		const bindingLines = dbMatch[1].matchAll(/^\s+(\w+):\s*(.+)$/gm);
		for (const match of bindingLines) {
			const bindingName = match[1].trim();
			const databaseId = match[2].trim();
			dbBindings[bindingName] = databaseId;
		}

		return { db: dbBindings, auth: hasAuth };
	} catch (error) {
		// File not found or parse error - return empty bindings
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { db: {} };
		}
		// eslint-disable-next-line no-console
		console.warn("[Ploy] Failed to parse ploy.yaml:", error);
		return { db: {} };
	}
}

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Call this in your next.config.ts to enable DB bindings during development.
 * The function parses your ploy.yaml file to discover database bindings
 * and creates mock D1 clients that proxy to the local Ploy API.
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import type { NextConfig } from "next";
 * import { initPloyForDev } from "@meetploy/nextjs";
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
 *
 * @example
 * ```typescript
 * // With manual binding configuration
 * await initPloyForDev({
 *   bindings: {
 *     db: { DB: "my-database-id" }
 *   },
 *   apiUrl: "http://localhost:4002"
 * });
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

	const apiUrl =
		config?.apiUrl ||
		process.env.PLOY_MOCK_SERVER_URL ||
		"http://localhost:4003";
	const configPath = config?.configPath || "./ploy.yaml";

	// Get bindings from config or ploy.yaml
	let bindings: { db?: Record<string, string>; auth?: boolean } =
		config?.bindings ?? {};
	const parsedConfig = await parseBindingsFromConfig(configPath);
	if (!config?.bindings) {
		bindings = parsedConfig;
	} else {
		// Merge with parsed auth config
		bindings.auth = parsedConfig.auth;
	}

	// Build env object with mock bindings
	const env: PloyEnv = {};

	if (bindings?.db) {
		for (const [bindingName, databaseId] of Object.entries(bindings.db)) {
			env[bindingName] = createDevD1(databaseId, apiUrl);
		}
	}

	// Add PLOY_AUTH binding if auth is configured
	if (bindings?.auth) {
		env.PLOY_AUTH = createDevPloyAuth(apiUrl);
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

	const features: string[] = [];
	const bindingNames = Object.keys(env).filter((k) => k !== "PLOY_AUTH");
	if (bindingNames.length > 0) {
		features.push(`bindings: ${bindingNames.join(", ")}`);
	}
	if (bindings?.auth) {
		features.push("auth");
	}
	if (features.length > 0) {
		// eslint-disable-next-line no-console
		console.log(
			`[Ploy] Development context initialized (${features.join(", ")})`,
		);
	}
}
