/**
 * Development mode support for Next.js integration.
 *
 * Provides initPloyForDev() which starts the emulator
 * and sets up mock binding clients that proxy to it for development with `next dev`.
 *
 * Also exports dev binding factory functions so @meetploy/nextjs can reuse them
 * instead of reimplementing its own.
 */

import {
	readPloyConfig,
	getWorkflowName,
	type PloyConfig,
} from "./config/ploy-config.js";
import { startMockServer, type MockServer } from "./services/mock-server.js";
import { ensureDataDir } from "./utils/paths.js";
import { initializeDatabases, type DatabaseManager } from "./utils/sqlite.js";

import type {
	Database,
	DBPreparedStatement,
	DBResult,
	PloyAuth,
	PloyUser,
	QueueBinding,
	QueueBatchMessage,
	QueueSendOptions,
	QueueSendResult,
	QueueSendBatchResult,
	WorkflowBinding,
	WorkflowExecution,
	WorkflowTriggerResult,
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
		/** Map of binding name to queue name */
		queue?: Record<string, string>;
		/** Map of binding name to workflow name */
		workflow?: Record<string, string>;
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
export function createDevDB(databaseId: string, apiUrl: string): Database {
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
export function createDevPloyAuth(apiUrl: string): PloyAuth {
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
 * Create a mock QueueBinding for local development.
 * Proxies requests to the emulator's mock server.
 */
export function createDevQueue(
	queueName: string,
	apiUrl: string,
): QueueBinding {
	return {
		async send(
			payload: unknown,
			opts?: QueueSendOptions,
		): Promise<QueueSendResult> {
			const response = await fetch(`${apiUrl}/queue/send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueName,
					payload,
					delaySeconds: opts?.delaySeconds,
				}),
			});
			if (!response.ok) {
				throw new Error(`Queue send failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				messageId?: string;
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Queue send failed");
			}
			return { messageId: result.messageId ?? "" };
		},

		async sendBatch(
			messages: QueueBatchMessage[],
		): Promise<QueueSendBatchResult> {
			const response = await fetch(`${apiUrl}/queue/batch-send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueName,
					messages,
				}),
			});
			if (!response.ok) {
				throw new Error(`Queue batch send failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				messageIds?: string[];
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Queue batch send failed");
			}
			return { messageIds: result.messageIds ?? [] };
		},
	};
}

/**
 * Create a mock WorkflowBinding for local development.
 * Proxies requests to the emulator's mock server.
 *
 * Workflow dispatch (fire-and-forget to the handler) is handled by the
 * mock server's triggerHandler when it has a workerUrl configured,
 * so this binding does NOT need to dispatch itself.
 */
export function createDevWorkflow(
	workflowName: string,
	apiUrl: string,
): WorkflowBinding {
	return {
		async trigger(input?: unknown): Promise<WorkflowTriggerResult> {
			const response = await fetch(`${apiUrl}/workflow/trigger`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ workflowName, input }),
			});
			if (!response.ok) {
				throw new Error(`Workflow trigger failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				executionId?: string;
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Workflow trigger failed");
			}
			return { executionId: result.executionId ?? "" };
		},

		async getExecution(id: string): Promise<WorkflowExecution> {
			const response = await fetch(`${apiUrl}/workflow/status`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId: id }),
			});
			if (!response.ok) {
				throw new Error(`Workflow status failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				execution?: {
					id: string;
					status: string;
					output?: unknown;
					error?: string;
				};
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Workflow status failed");
			}
			const exec = result.execution ?? {
				id: "",
				status: "unknown",
				output: undefined,
				error: undefined,
			};
			return {
				id: exec.id,
				status: exec.status as WorkflowExecution["status"],
				output: exec.output,
				errorMessage: exec.error,
			};
		},

		async cancel(id: string): Promise<void> {
			const response = await fetch(`${apiUrl}/workflow/cancel`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId: id }),
			});
			if (!response.ok) {
				throw new Error(`Workflow cancel failed: ${await response.text()}`);
			}
			const result = (await response.json()) as {
				success: boolean;
				error?: string;
			};
			if (!result.success) {
				throw new Error(result.error ?? "Workflow cancel failed");
			}
		},
	};
}

/**
 * Build a PloyEnv object with mock bindings from the ploy config.
 */
export function buildDevEnv(ployConfig: PloyConfig, apiUrl: string): PloyEnv {
	const env: PloyEnv = {};

	if (ployConfig.db) {
		for (const [bindingName, databaseId] of Object.entries(ployConfig.db)) {
			env[bindingName] = createDevDB(databaseId, apiUrl);
		}
	}

	if (ployConfig.queue) {
		for (const [bindingName, queueName] of Object.entries(ployConfig.queue)) {
			env[bindingName] = createDevQueue(queueName, apiUrl);
		}
	}

	if (ployConfig.workflow) {
		for (const [bindingName, value] of Object.entries(ployConfig.workflow)) {
			const workflowName = getWorkflowName(value);
			env[bindingName] = createDevWorkflow(workflowName, apiUrl);
		}
	}

	if (ployConfig.auth) {
		env.PLOY_AUTH = createDevPloyAuth(apiUrl);
	}

	return env;
}

// Store mock server and db manager for cleanup
let mockServer: MockServer | null = null;
let dbManager: DatabaseManager | null = null;

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Call this in your next.config.ts to enable bindings during development.
 * This starts the emulator's mock server and creates clients that proxy to it.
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

	const configPath = config?.configPath ?? "./ploy.yaml";
	const projectDir = process.cwd();

	// Read ploy.yaml config or use manual bindings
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

	// Override with manual bindings if provided
	if (config?.bindings?.db) {
		ployConfig = { ...ployConfig, db: config.bindings.db };
	}
	if (config?.bindings?.queue) {
		ployConfig = { ...ployConfig, queue: config.bindings.queue };
	}
	if (config?.bindings?.workflow) {
		ployConfig = { ...ployConfig, workflow: config.bindings.workflow };
	}

	// Check if we have anything to set up
	const hasDbBindings = ployConfig.db && Object.keys(ployConfig.db).length > 0;
	const hasQueueBindings =
		ployConfig.queue && Object.keys(ployConfig.queue).length > 0;
	const hasWorkflowBindings =
		ployConfig.workflow && Object.keys(ployConfig.workflow).length > 0;
	const hasAuthConfig = !!ployConfig.auth;

	if (
		!hasDbBindings &&
		!hasQueueBindings &&
		!hasWorkflowBindings &&
		!hasAuthConfig
	) {
		return;
	}

	// Check if running under `pnpm ploy dev` which manages its own mock server
	const cliMockServerUrl = process.env.PLOY_MOCK_SERVER_URL;
	if (cliMockServerUrl) {
		// When running under `ploy dev`, the CLI already started the mock server.
		// We just need to set up binding clients to point to it.
		const env = buildDevEnv(ployConfig, cliMockServerUrl);

		const context: PloyContext = { env, cf: undefined, ctx: undefined };
		(globalThis as Record<string, unknown>).__PLOY_DEV_CONTEXT__ = context;
		Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
			get() {
				return context;
			},
			configurable: true,
		});

		const features = describeFeatures(env, hasAuthConfig);
		// eslint-disable-next-line no-console
		console.log(
			`[Ploy] Using CLI mock server at ${cliMockServerUrl} (${features.join(", ")})`,
		);
		return;
	}

	// Standalone mode: start our own mock server
	ensureDataDir(projectDir);
	dbManager = initializeDatabases(projectDir);
	mockServer = await startMockServer(dbManager, ployConfig, {});

	const apiUrl = `http://localhost:${String(mockServer.port)}`;

	const env = buildDevEnv(ployConfig, apiUrl);

	if (hasAuthConfig) {
		process.env.NEXT_PUBLIC_PLOY_AUTH_URL = `${apiUrl}/auth`;
	}

	const context: PloyContext = { env, cf: undefined, ctx: undefined };
	(globalThis as Record<string, unknown>).__PLOY_DEV_CONTEXT__ = context;
	Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
		get() {
			return context;
		},
		configurable: true,
	});

	const features = describeFeatures(env, hasAuthConfig);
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
}

function describeFeatures(env: PloyEnv, hasAuth: boolean): string[] {
	const features: string[] = [];
	const bindingNames = Object.keys(env).filter((k) => k !== "PLOY_AUTH");
	if (bindingNames.length > 0) {
		features.push(`bindings: ${bindingNames.join(", ")}`);
	}
	if (hasAuth) {
		features.push("auth");
	}
	return features;
}
