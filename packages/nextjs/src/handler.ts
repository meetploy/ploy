/**
 * Ploy development handler for Next.js.
 *
 * This module provides route handlers for queue, workflow, and cron
 * processing during local development. It eliminates the need for users to create
 * their own handler routes.
 *
 * @example
 * Create `app/ploy-handler/[[...path]]/route.ts`:
 * ```typescript
 * export { GET, POST } from "@meetploy/nextjs/handler";
 * ```
 *
 * @packageDocumentation
 */

import { getPloyContext } from "./context.js";
import { importPloyHandlers } from "./handlers-source.js";

import type { PloyEnv } from "./types.js";
import type {
	ExecutionContext,
	QueueMessageEvent,
	ScheduledEvent,
	WorkflowStep,
} from "@meetploy/types";

// Global storage for handlers imported from ploy.ts
const PLOY_HANDLERS_SYMBOL = Symbol.for("__ploy-handlers__");

interface WorkflowHandlerContext {
	input: unknown;
	step: WorkflowStep;
	env: PloyEnv;
}

interface StructuredWorkflowEntry {
	handler: (context: WorkflowHandlerContext) => Promise<unknown>;
	onError?: (error: Error, context: WorkflowHandlerContext) => Promise<void>;
}

interface PloyHandlers {
	message?: (
		event: QueueMessageEvent,
		env: PloyEnv,
		ctx: ExecutionContext,
	) => Promise<void>;
	workflows?: Record<string, StructuredWorkflowEntry>;
	scheduled?: (
		event: ScheduledEvent,
		env: PloyEnv,
		ctx: ExecutionContext,
	) => void | Promise<void>;
}

const MAX_ERROR_CAUSE_DEPTH = 5;

function formatErrorForStorage(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}

	let result = error.stack ?? `${error.name}: ${error.message}`;
	const seen = new Set<unknown>();
	let cause: unknown = error.cause;
	let depth = 0;

	while (
		cause !== null &&
		cause !== undefined &&
		depth < MAX_ERROR_CAUSE_DEPTH
	) {
		if (seen.has(cause)) {
			result += "\n\nCaused by: [cycle detected in error causes]";
			break;
		}
		seen.add(cause);

		if (cause instanceof Error) {
			result += `\n\nCaused by: ${cause.stack ?? `${cause.name}: ${cause.message}`}`;
			cause = cause.cause;
		} else {
			result += `\n\nCaused by: ${typeof cause === "string" ? cause : JSON.stringify(cause)}`;
			break;
		}

		depth++;
	}

	if (cause !== null && cause !== undefined && depth >= MAX_ERROR_CAUSE_DEPTH) {
		result += "\n\nCaused by: [additional error causes truncated]";
	}

	return result;
}

/**
 * Register handlers from ploy.ts for use by the development handler.
 * Called by initPloyForDev() after importing the user's ploy.ts.
 */
export function registerHandlers(handlers: PloyHandlers): void {
	(globalThis as Record<symbol, unknown>)[PLOY_HANDLERS_SYMBOL] = handlers;
}

/**
 * Get the registered handlers.
 * If handlers aren't registered yet (e.g., in a worker process), try to load them.
 */
async function getHandlers(): Promise<PloyHandlers | undefined> {
	const registered = (globalThis as Record<symbol, unknown>)[
		PLOY_HANDLERS_SYMBOL
	] as PloyHandlers | undefined;

	if (registered) {
		return registered;
	}

	// Handlers aren't registered, so load them here. This handles the case
	// where the request handler runs in a different process than where
	// initPloyForDev() was called.
	const loaded = await importPloyHandlers<PloyHandlers>();
	if (!loaded) {
		return undefined;
	}

	// Cache for future requests
	(globalThis as Record<symbol, unknown>)[PLOY_HANDLERS_SYMBOL] =
		loaded.handlers;
	return loaded.handlers;
}

/**
 * Create a NextResponse (we import dynamically to avoid bundling issues).
 */
function createResponse(body: unknown, init?: ResponseInit): Response {
	return new Response(JSON.stringify(body), {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(init?.headers as Record<string, string> | undefined),
		},
	});
}

/**
 * Handle queue message delivery from the queue processor.
 */
async function handleQueueMessage(request: Request): Promise<Response> {
	const handlers = await getHandlers();
	if (!handlers?.message) {
		return createResponse(
			{ success: false, error: "No queue handler registered" },
			{ status: 404 },
		);
	}

	try {
		const queueName = request.headers.get("X-Ploy-Queue-Name");
		const messageId = request.headers.get("X-Ploy-Message-Id");
		const attempt = request.headers.get("X-Ploy-Message-Attempt");

		if (!queueName || !messageId) {
			return createResponse(
				{ success: false, error: "Missing queue headers" },
				{ status: 400 },
			);
		}

		const payload: unknown = await request.json();
		const { env, ctx: requestCtx } = getPloyContext();

		const event: QueueMessageEvent = {
			id: messageId,
			queueName,
			payload,
			attempt: parseInt(attempt ?? "1", 10),
			timestamp: new Date(),
		};

		const ctx: ExecutionContext = requestCtx ?? {
			waitUntil: () => {},
			passThroughOnException: () => {},
		};

		await handlers.message(event, env, ctx);

		return createResponse({
			success: true,
			processed: true,
			messageId,
		});
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Ploy Handler] Queue error:", error);
		return createResponse(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}

/**
 * Handle a cron trigger from the local cron scheduler.
 *
 * Mirrors the production wrapper: all trigger metadata arrives in headers and
 * the response reports whether the handler asked not to be retried.
 */
async function handleCronTrigger(request: Request): Promise<Response> {
	const handlers = await getHandlers();
	if (!handlers?.scheduled) {
		return createResponse(
			{
				success: false,
				error:
					"No scheduled handler registered. Export a scheduled(event, env, ctx) handler to process cron triggers.",
			},
			{ status: 404 },
		);
	}

	const cron = request.headers.get("X-Ploy-Cron-Expression");
	if (!cron) {
		return createResponse(
			{ success: false, error: "Missing X-Ploy-Cron-Expression header" },
			{ status: 400 },
		);
	}

	const scheduledTime = parseInt(
		request.headers.get("X-Ploy-Cron-Scheduled-Time") ?? String(Date.now()),
		10,
	);

	let noRetry = false;
	const event: ScheduledEvent = {
		cron,
		scheduledTime,
		noRetry: () => {
			noRetry = true;
		},
	};

	try {
		// Inside the try: a missing dev context throws, and the scheduler
		// should record that as a failed execution with a readable message
		// rather than Next's HTML error page.
		const { env, ctx: requestCtx } = getPloyContext();
		const ctx: ExecutionContext = requestCtx ?? {
			waitUntil: () => {},
			passThroughOnException: () => {},
		};

		await handlers.scheduled(event, env, ctx);
		return createResponse({ success: true, noRetry });
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Ploy Handler] Cron error:", error);
		return createResponse(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}

/**
 * Handle workflow execution from the workflow dispatcher.
 */
async function handleWorkflowExecution(request: Request): Promise<Response> {
	const apiUrl = process.env.PLOY_MOCK_SERVER_URL ?? "http://localhost:4003";
	let executionId: string | null = null;
	let workflowName: string | null = null;
	let input: unknown = {};
	let step: WorkflowStep | null = null;

	const handlers = await getHandlers();
	if (!handlers?.workflows) {
		return createResponse(
			{ success: false, error: "No workflow handlers registered" },
			{ status: 404 },
		);
	}

	try {
		workflowName = request.headers.get("X-Ploy-Workflow-Name");
		executionId = request.headers.get("X-Ploy-Execution-Id");

		if (!workflowName || !executionId) {
			return createResponse(
				{ success: false, error: "Missing workflow headers" },
				{ status: 400 },
			);
		}

		input = await request.json();

		// eslint-disable-next-line no-console
		console.log("[Ploy Handler] Starting workflow:", {
			workflowName,
			executionId,
		});

		const { env } = getPloyContext();

		if (!(workflowName in handlers.workflows)) {
			const errorMessage = `Unknown workflow: ${workflowName}`;
			await fetch(`${apiUrl}/workflow/fail`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, error: errorMessage }),
			});
			return createResponse(
				{ success: false, error: errorMessage },
				{ status: 400 },
			);
		}

		// Create the step context
		const execId = executionId;
		let stepIndex = 0;

		step = {
			async run<T>(
				stepName: string,
				fn: () => T | Promise<T>,
				options?: { retries?: number; input?: unknown },
			): Promise<T> {
				const currentStepIndex = stepIndex++;
				const maxRetries = options?.retries ?? 0;

				const startResponse = await fetch(`${apiUrl}/workflow/step/start`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName,
						stepIndex: currentStepIndex,
						input: options?.input,
					}),
				});

				if (!startResponse.ok) {
					throw new Error(
						`Failed to start step: ${await startResponse.text()}`,
					);
				}

				const startResult = (await startResponse.json()) as {
					success: boolean;
					alreadyCompleted?: boolean;
					output?: T;
				};

				if (startResult.alreadyCompleted) {
					return startResult.output as T;
				}

				const startTime = Date.now();
				let lastError: Error | null = null;

				for (let attempt = 0; attempt <= maxRetries; attempt++) {
					try {
						const result = await fn();
						const durationMs = Date.now() - startTime;

						await fetch(`${apiUrl}/workflow/step/complete`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								executionId: execId,
								stepName,
								input: options?.input,
								output: result,
								durationMs,
								attempt: attempt + 1,
								maxRetries,
							}),
						});

						return result;
					} catch (error) {
						lastError =
							error instanceof Error ? error : new Error(String(error));
						if (attempt < maxRetries) {
							const durationMs = Date.now() - startTime;
							const retryResponse = await fetch(
								`${apiUrl}/workflow/step/retry`,
								{
									method: "POST",
									headers: { "Content-Type": "application/json" },
									body: JSON.stringify({
										executionId: execId,
										stepName,
										input: options?.input,
										error: formatErrorForStorage(lastError),
										durationMs,
										attempt: attempt + 1,
										maxRetries,
									}),
								},
							);

							if (!retryResponse.ok) {
								throw new Error(
									`Failed to record step retry: ${await retryResponse.text()}`,
								);
							}

							await new Promise<void>((resolve) => {
								setTimeout(
									resolve,
									Math.min(1000 * Math.pow(2, attempt), 30000),
								);
							});
						}
					}
				}

				const durationMs = Date.now() - startTime;
				await fetch(`${apiUrl}/workflow/step/fail`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName,
						input: options?.input,
						error: formatErrorForStorage(
							lastError ?? new Error("Step execution failed"),
						),
						durationMs,
						attempt: maxRetries + 1,
						maxRetries,
					}),
				});

				throw lastError ?? new Error("Step execution failed");
			},

			async sleep(durationMs: number): Promise<void> {
				const sleepStepName = `__sleep_${String(stepIndex++)}`;

				await fetch(`${apiUrl}/workflow/step/start`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName: sleepStepName,
						stepIndex: stepIndex - 1,
						input: { sleptMs: durationMs },
					}),
				});

				await new Promise<void>((resolve) => {
					setTimeout(resolve, durationMs);
				});

				await fetch(`${apiUrl}/workflow/step/complete`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName: sleepStepName,
						input: { sleptMs: durationMs },
						output: { sleptMs: durationMs },
						durationMs,
						attempt: 1,
						maxRetries: 0,
					}),
				});
			},
		};

		const workflowEntry = handlers.workflows[workflowName];
		const workflowFn = workflowEntry?.handler;
		if (typeof workflowFn !== "function") {
			throw new Error(
				`Invalid workflow definition for: ${workflowName}. Expected { handler: Function, onError?: Function }.`,
			);
		}
		const context = { input, step, env };
		const output = await workflowFn(context);

		// Mark workflow as complete
		await fetch(`${apiUrl}/workflow/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ executionId, output }),
		});

		// eslint-disable-next-line no-console
		console.log("[Ploy Handler] Workflow completed:", output);

		return createResponse({ success: true, output });
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Ploy Handler] Workflow error:", error);

		// Call onError hook if defined
		if (workflowName && workflowName in handlers.workflows) {
			const catchOnError = handlers.workflows[workflowName]?.onError;
			if (catchOnError) {
				try {
					const err = error instanceof Error ? error : new Error(String(error));
					const { env: catchEnv } = getPloyContext();
					const errorStep: WorkflowStep = step ?? {
						run: () => {
							throw new Error("Cannot run steps in onError handler");
						},
						sleep: () => {
							throw new Error("Cannot sleep in onError handler");
						},
					};
					await catchOnError(err, {
						input,
						step: errorStep,
						env: catchEnv,
					});
				} catch (onErrorError) {
					// eslint-disable-next-line no-console
					console.error("[Ploy Handler] onError handler failed:", onErrorError);
				}
			}
		}

		if (executionId) {
			await fetch(`${apiUrl}/workflow/fail`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					error: error instanceof Error ? error.message : String(error),
				}),
			}).catch(() => {});
		}

		return createResponse(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}

/**
 * GET handler - returns status info.
 */
export async function GET(): Promise<Response> {
	const handlers = await getHandlers();
	return createResponse({
		ploy: true,
		development: true,
		hasQueueHandler: !!handlers?.message,
		hasWorkflowHandlers: !!handlers?.workflows,
		hasScheduledHandler: !!handlers?.scheduled,
		workflowNames: handlers?.workflows ? Object.keys(handlers.workflows) : [],
	});
}

/**
 * POST handler - processes queue messages, workflow executions, and cron
 * triggers.
 */
export async function POST(request: Request): Promise<Response> {
	// Check for queue message delivery
	if (request.headers.get("X-Ploy-Queue-Delivery") === "true") {
		return await handleQueueMessage(request);
	}

	// Check for workflow execution
	if (request.headers.get("X-Ploy-Workflow-Execution") === "true") {
		return await handleWorkflowExecution(request);
	}

	// Check for cron trigger
	if (request.headers.get("X-Ploy-Cron-Trigger") === "true") {
		return await handleCronTrigger(request);
	}

	return createResponse(
		{ success: false, error: "Unknown request type" },
		{ status: 400 },
	);
}
