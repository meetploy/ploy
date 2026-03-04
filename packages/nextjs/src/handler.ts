/**
 * Ploy development handler for Next.js.
 *
 * This module provides route handlers for queue and workflow processing
 * during local development. It eliminates the need for users to create
 * their own handler routes.
 *
 * Workflow step execution is delegated to the emulator's executeWorkflow()
 * — no workflow business logic is reimplemented here.
 *
 * @example
 * Create `app/ploy-handler/[[...path]]/route.ts`:
 * ```typescript
 * export { GET, POST } from "@meetploy/nextjs/handler";
 * ```
 *
 * @packageDocumentation
 */

import { executeWorkflow } from "@meetploy/emulator/runtime/workflow-executor";

import { getPloyContext } from "./context.js";

import type { PloyEnv } from "./types.js";
import type {
	ExecutionContext,
	QueueMessageEvent,
	WorkflowContext,
	WorkflowStep,
} from "@meetploy/types";

// Global storage for handlers imported from ploy.ts
const PLOY_HANDLERS_SYMBOL = Symbol.for("__ploy-handlers__");

interface PloyHandlers {
	message?: (
		event: QueueMessageEvent,
		env: PloyEnv,
		ctx: ExecutionContext,
	) => Promise<void>;
	workflows?: Record<
		string,
		{
			handler: (context: {
				input: unknown;
				step: WorkflowStep;
				env: PloyEnv;
			}) => Promise<unknown>;
			onError?: (
				error: Error,
				context: {
					input: unknown;
					step: WorkflowStep;
					env: PloyEnv;
				},
			) => Promise<void>;
		}
	>;
}

/**
 * Register handlers from ploy.ts for use by the development handler.
 * Called by initPloyForDev() after importing the user's ploy.ts.
 */
export function registerHandlers(handlers: PloyHandlers): void {
	(globalThis as Record<symbol, unknown>)[PLOY_HANDLERS_SYMBOL] = handlers;
}

// Paths to search for ploy.ts handlers (same as in dev.ts)
const PLOY_HANDLERS_PATHS = [
	"ploy.ts",
	"ploy.js",
	"src/ploy.ts",
	"src/ploy.js",
	"app/ploy.ts",
	"app/ploy.js",
];

/**
 * Get the registered handlers.
 * If handlers aren't registered yet (e.g., in a worker process), try to load them.
 */
async function getHandlers(): Promise<PloyHandlers | undefined> {
	let handlers = (globalThis as Record<symbol, unknown>)[
		PLOY_HANDLERS_SYMBOL
	] as PloyHandlers | undefined;

	// If handlers aren't registered, try to load them dynamically
	// This handles the case where the request handler runs in a different process
	// than where initPloyForDev() was called
	if (!handlers) {
		try {
			const fs = await import("node:fs/promises");
			const path = await import("node:path");
			const cwd = process.cwd();

			for (const handlerPath of PLOY_HANDLERS_PATHS) {
				const fullPath = path.resolve(cwd, handlerPath);
				try {
					await fs.access(fullPath);
					const fileUrl = `file://${fullPath}`;
					const module = (await import(fileUrl)) as Record<string, unknown>;
					handlers = (module.default ?? module) as PloyHandlers;

					if (handlers.message ?? handlers.workflows) {
						// Cache for future requests
						(globalThis as Record<symbol, unknown>)[PLOY_HANDLERS_SYMBOL] =
							handlers;
						break;
					}
				} catch {
					// File doesn't exist or import failed, continue searching
				}
			}
		} catch {
			// Ignore errors in dynamic loading
		}
	}

	return handlers;
}

/**
 * Create a Response with JSON body.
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
		const { env } = getPloyContext();

		const event: QueueMessageEvent = {
			id: messageId,
			queueName,
			payload,
			attempt: parseInt(attempt ?? "1", 10),
			timestamp: new Date(),
		};

		const ctx: ExecutionContext = {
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
 * Handle workflow execution from the workflow dispatcher.
 *
 * Delegates to the emulator's executeWorkflow() for the actual step
 * execution, completion, and failure lifecycle — no business logic here.
 */
async function handleWorkflowExecution(request: Request): Promise<Response> {
	const apiUrl = process.env.PLOY_MOCK_SERVER_URL ?? "http://localhost:4003";

	const handlers = await getHandlers();
	if (!handlers?.workflows) {
		return createResponse(
			{ success: false, error: "No workflow handlers registered" },
			{ status: 404 },
		);
	}

	const workflowName = request.headers.get("X-Ploy-Workflow-Name");
	const executionId = request.headers.get("X-Ploy-Execution-Id");

	if (!workflowName || !executionId) {
		return createResponse(
			{ success: false, error: "Missing workflow headers" },
			{ status: 400 },
		);
	}

	const input: unknown = await request.json();

	// eslint-disable-next-line no-console
	console.log("[Ploy Handler] Starting workflow:", {
		workflowName,
		executionId,
	});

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

	const workflowEntry = handlers.workflows[workflowName];
	const workflowFn = workflowEntry.handler;
	if (typeof workflowFn !== "function") {
		return createResponse(
			{
				success: false,
				error: `Invalid workflow definition for: ${workflowName}`,
			},
			{ status: 400 },
		);
	}

	try {
		const { env } = getPloyContext();

		// Delegate to the emulator's executeWorkflow — it handles:
		// - Creating the step context (step.run, step.sleep)
		// - Retry logic with exponential backoff
		// - Step state tracking (start/complete/fail via mock server)
		// - Idempotent step caching
		// - Workflow completion/failure reporting
		// - onError callback invocation
		const output = await executeWorkflow(
			executionId,
			workflowFn as (context: WorkflowContext<PloyEnv>) => Promise<unknown>,
			input,
			env,
			apiUrl,
			undefined, // defaultRetries — uses emulator default (3)
			workflowEntry.onError as
				| ((error: Error, context: WorkflowContext<PloyEnv>) => Promise<void>)
				| undefined,
		);

		// eslint-disable-next-line no-console
		console.log("[Ploy Handler] Workflow completed:", output);

		return createResponse({ success: true, output });
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Ploy Handler] Workflow error:", error);

		// executeWorkflow already reported the failure to the mock server
		// and called the onError handler, so we just return the error response.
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
		workflowNames: handlers?.workflows ? Object.keys(handlers.workflows) : [],
	});
}

/**
 * POST handler - processes queue messages and workflow executions.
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

	return createResponse(
		{ success: false, error: "Unknown request type" },
		{ status: 400 },
	);
}
