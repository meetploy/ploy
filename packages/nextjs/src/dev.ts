/**
 * Development mode support for Ploy Next.js integration.
 *
 * Provides initPloyForDev() which sets up mock DB, Queue, and Workflow
 * clients that proxy to the local Ploy API for development with `next dev`.
 */

import { registerHandlers } from "./handler.js";

import type { PloyContext, PloyDevConfig, PloyEnv } from "./types.js";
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

// Store queue processor interval for cleanup
let queueProcessorInterval: ReturnType<typeof setInterval> | null = null;

// Store workflow handler URL for use by createDevWorkflow
let workflowHandlerUrlGlobal: string | undefined;

// Paths to search for ploy.ts handlers (same as builder)
const PLOY_HANDLERS_PATHS = [
	"ploy.ts",
	"ploy.js",
	"src/ploy.ts",
	"src/ploy.js",
	"app/ploy.ts",
	"app/ploy.js",
];

/**
 * Find and import the user's ploy.ts handlers file.
 */
async function findAndImportHandlers(): Promise<{
	message?: (event: unknown, env: unknown, ctx: unknown) => Promise<void>;
	workflows?: Record<
		string,
		{
			handler: (context: {
				input: unknown;
				step: unknown;
				env: unknown;
			}) => Promise<unknown>;
			onError?: (
				error: Error,
				context: {
					input: unknown;
					step: unknown;
					env: unknown;
				},
			) => Promise<void>;
		}
	>;
} | null> {
	try {
		const fs = await import("node:fs/promises");
		const path = await import("node:path");

		const cwd = process.cwd();

		for (const handlerPath of PLOY_HANDLERS_PATHS) {
			const fullPath = path.resolve(cwd, handlerPath);
			try {
				await fs.access(fullPath);
				// File exists, try to import it
				// Use file:// URL for cross-platform compatibility
				const fileUrl = `file://${fullPath}`;
				const module = (await import(fileUrl)) as Record<string, unknown>;
				const handlers = (module.default ?? module) as {
					message?: (
						event: unknown,
						env: unknown,
						ctx: unknown,
					) => Promise<void>;
					workflows?: Record<
						string,
						{
							handler: (context: {
								input: unknown;
								step: unknown;
								env: unknown;
							}) => Promise<unknown>;
							onError?: (
								error: Error,
								context: {
									input: unknown;
									step: unknown;
									env: unknown;
								},
							) => Promise<void>;
						}
					>;
				};

				if (handlers.message ?? handlers.workflows) {
					// eslint-disable-next-line no-console
					console.log(`[Ploy] Loaded handlers from ${handlerPath}`);
					return handlers;
				}
			} catch {
				// File doesn't exist or import failed, continue searching
			}
		}

		return null;
	} catch {
		return null;
	}
}

/**
 * Create a queue processor that polls for messages and delivers them to the handler URL.
 */
function startQueueProcessor(
	queueBindings: Record<string, string>,
	apiUrl: string,
	handlerUrl: string,
): void {
	if (queueProcessorInterval) {
		return;
	}

	async function processQueues(): Promise<void> {
		for (const [bindingName, queueName] of Object.entries(queueBindings)) {
			await processQueue(bindingName, queueName);
		}
	}

	async function processQueue(
		bindingName: string,
		queueName: string,
	): Promise<void> {
		try {
			// Receive messages from the queue via mock server
			const receiveResponse = await fetch(`${apiUrl}/queue/receive`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueName,
					maxMessages: 10,
					visibilityTimeoutSeconds: 30,
				}),
			});

			if (!receiveResponse.ok) {
				return;
			}

			const receiveResult = (await receiveResponse.json()) as {
				success: boolean;
				messages?: Array<{
					id: string;
					payload: unknown;
					attempt: number;
					deliveryId: string;
				}>;
				error?: string;
			};

			if (!receiveResult.success || !receiveResult.messages?.length) {
				return;
			}

			// Process each message by calling the handler URL
			for (const message of receiveResult.messages) {
				try {
					const handlerResponse = await fetch(handlerUrl, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Ploy-Queue-Delivery": "true",
							"X-Ploy-Queue-Name": queueName,
							"X-Ploy-Queue-Binding": bindingName,
							"X-Ploy-Message-Id": message.id,
							"X-Ploy-Delivery-Id": message.deliveryId,
							"X-Ploy-Message-Attempt": String(message.attempt),
						},
						body: JSON.stringify(message.payload),
					});

					if (handlerResponse.ok) {
						// Acknowledge successful processing
						await fetch(`${apiUrl}/queue/ack`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								messageId: message.id,
								deliveryId: message.deliveryId,
							}),
						});
					} else {
						// Retry on failure
						await fetch(`${apiUrl}/queue/retry`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								messageId: message.id,
								deliveryId: message.deliveryId,
							}),
						});
					}
				} catch {
					// Retry on error
					await fetch(`${apiUrl}/queue/retry`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							messageId: message.id,
							deliveryId: message.deliveryId,
						}),
					}).catch(() => {});
				}
			}
		} catch {
			// Ignore errors in queue polling
		}
	}

	queueProcessorInterval = setInterval(() => {
		processQueues().catch(() => {});
	}, 1000);

	// eslint-disable-next-line no-console
	console.log(
		`[Ploy] Queue processor started, polling ${apiUrl}/queue/receive, delivering to ${handlerUrl}`,
	);
}

/**
 * Stop the queue processor.
 */
function stopQueueProcessor(): void {
	if (queueProcessorInterval) {
		clearInterval(queueProcessorInterval);
		queueProcessorInterval = null;
	}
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
					return result.results.map((row) => keys.map((k) => row[k]) as T[]);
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

/**
 * Create a mock QueueBinding for local development.
 * Proxies requests to the emulator's mock server.
 */
function createDevQueue(queueName: string, apiUrl: string): QueueBinding {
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
 */
function createDevWorkflow(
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

			// Dispatch the workflow execution to the handler URL (fire and forget)
			if (workflowHandlerUrlGlobal) {
				fetch(workflowHandlerUrlGlobal, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Workflow-Execution": "true",
						"X-Ploy-Workflow-Name": workflowName,
						"X-Ploy-Execution-Id": result.executionId ?? "",
					},
					body: JSON.stringify(input),
				}).catch(() => {
					// Ignore errors - the workflow will be marked as failed if needed
				});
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
 * Parse a YAML section to extract key-value bindings.
 */
function parseYamlSection(
	content: string,
	sectionName: string,
): Record<string, string> {
	const regex = new RegExp(`^${sectionName}:\\s*\\n((?:\\s+\\S.*\\n?)+)`, "m");
	const match = content.match(regex);
	if (!match) {
		return {};
	}

	const bindings: Record<string, string> = {};
	const lines = match[1].split("\n");

	let currentBinding: string | null = null;
	for (const line of lines) {
		// Top-level binding line (2-space or 1-tab indent): "  MY_BINDING: value" or "  MY_BINDING:"
		const topLevel = line.match(/^(?:\t| {2})(\w+):\s*(.*)$/);
		if (topLevel) {
			currentBinding = topLevel[1].trim();
			const value = topLevel[2].trim();
			if (value) {
				// Simple string value: "MY_BINDING: my-name"
				bindings[currentBinding] = value;
			}
			continue;
		}
		// Nested line (4+ spaces or 2+ tabs): "    name: my-name"
		if (currentBinding && !bindings[currentBinding]) {
			const nested = line.match(/^\s{4,}name:\s*(.+)$/);
			if (nested) {
				bindings[currentBinding] = nested[1].trim();
			}
		}
	}

	return bindings;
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

		// Parse all binding sections
		const dbBindings = parseYamlSection(content, "db");
		const queueBindings = parseYamlSection(content, "queue");
		const workflowBindings = parseYamlSection(content, "workflow");

		return {
			db: dbBindings,
			queue: queueBindings,
			workflow: workflowBindings,
			auth: hasAuth,
		};
	} catch (error) {
		// File not found or parse error - return empty bindings
		if (
			error instanceof Error &&
			"code" in error &&
			(error as NodeJS.ErrnoException).code === "ENOENT"
		) {
			return { db: {}, queue: {}, workflow: {} };
		}
		// eslint-disable-next-line no-console
		console.warn("[Ploy] Failed to parse ploy.yaml:", error);
		return { db: {}, queue: {}, workflow: {} };
	}
}

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Call this in your next.config.ts to enable DB bindings during development.
 * The function parses your ploy.yaml file to discover database bindings
 * and creates mock DB clients that proxy to the local Ploy API.
 *
 * For queue and workflow handlers, it automatically imports your ploy.ts file
 * and registers the handlers. You just need to create a route file at
 * `app/ploy-handler/[[...path]]/route.ts` with:
 *
 * ```typescript
 * export { GET, POST } from "@meetploy/nextjs/handler";
 * ```
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import type { NextConfig } from "next";
 *
 * if (process.env.NODE_ENV === "development") {
 *   const { initPloyForDev } = await import("@meetploy/nextjs");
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

	const apiUrl =
		config?.apiUrl ??
		process.env.PLOY_MOCK_SERVER_URL ??
		"http://localhost:4003";
	const configPath = config?.configPath ?? "./ploy.yaml";

	// Get bindings from config or ploy.yaml
	let bindings: {
		db?: Record<string, string>;
		queue?: Record<string, string>;
		workflow?: Record<string, string>;
		auth?: boolean;
	} = config?.bindings ?? {};
	const parsedConfig = await parseBindingsFromConfig(configPath);
	if (!config?.bindings) {
		bindings = parsedConfig;
	} else {
		// Merge with parsed auth config
		bindings.auth = parsedConfig.auth;
	}

	// Build env object with mock bindings
	const env: PloyEnv = {};

	if (bindings.db) {
		for (const [bindingName, databaseId] of Object.entries(bindings.db)) {
			env[bindingName] = createDevDB(databaseId, apiUrl);
		}
	}

	if (bindings.queue) {
		for (const [bindingName, queueName] of Object.entries(bindings.queue)) {
			env[bindingName] = createDevQueue(queueName, apiUrl);
		}
	}

	if (bindings.workflow) {
		for (const [bindingName, workflowName] of Object.entries(
			bindings.workflow,
		)) {
			env[bindingName] = createDevWorkflow(workflowName, apiUrl);
		}
	}

	// Add PLOY_AUTH binding if auth is configured
	if (bindings.auth) {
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
	if (bindings.auth) {
		features.push("auth");
	}
	if (features.length > 0) {
		// eslint-disable-next-line no-console
		console.log(
			`[Ploy] Development context initialized (${features.join(", ")})`,
		);
	}

	// Determine the handler URL
	const port = process.env.PORT ?? "3000";
	const handlerUrl =
		config?.queueHandlerUrl ?? `http://localhost:${port}/ploy-handler`;

	// Auto-import ploy.ts and register handlers
	const hasQueueBindings =
		bindings.queue && Object.keys(bindings.queue).length > 0;
	const hasWorkflowBindings =
		bindings.workflow && Object.keys(bindings.workflow).length > 0;

	if (hasQueueBindings || hasWorkflowBindings) {
		const handlers = await findAndImportHandlers();
		if (handlers) {
			// Register handlers for use by the /_ploy/handler route
			registerHandlers(handlers);

			// Start queue processor if queue bindings exist
			if (hasQueueBindings && handlers.message) {
				startQueueProcessor(bindings.queue ?? {}, apiUrl, handlerUrl);

				// Set up cleanup on process exit
				const cleanup = () => {
					stopQueueProcessor();
				};

				process.on("exit", cleanup);
				process.on("SIGINT", () => {
					cleanup();
					process.exit(0);
				});
				process.on("SIGTERM", () => {
					cleanup();
					process.exit(0);
				});
			}

			// Set workflow handler URL for dispatch
			if (hasWorkflowBindings && handlers.workflows) {
				workflowHandlerUrlGlobal = handlerUrl;
				// eslint-disable-next-line no-console
				console.log(
					`[Ploy] Workflow executions will be dispatched to ${handlerUrl}`,
				);
			}
		} else {
			// eslint-disable-next-line no-console
			console.log(
				"[Ploy] Queue/workflow bindings configured but no ploy.ts handlers found.",
			);
		}
	}
}
