/**
 * Ploy development handler for Next.js.
 *
 * This module provides route handlers for queue, workflow, cron, and email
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

import { AUTH_HOOK_HEADER, runAuthHook } from "./auth-hook-runtime.js";
import { getPloyContext } from "./context.js";
import {
	createEmailError,
	createInboundEmailMessage,
} from "./email-inbound-runtime.js";
import { importPloyHandlers } from "./handlers-source.js";
import { queueMessageFailureBody } from "./queue-delivery.js";
import {
	createWorkflowRuntime,
	formatErrorForStorage,
	WORKFLOW_SUSPENDABLE_HEADER,
} from "./workflow-step-runtime.js";

import type { PloyEnv } from "./types.js";
import type {
	AuthHooks,
	EmailHandler,
	ExecutionContext,
	QueueMessageEvent,
	ScheduledEvent,
	WorkflowStep,
	QueueMessageResult,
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
		// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
	) => void | QueueMessageResult | Promise<void | QueueMessageResult>;
	workflows?: Record<string, StructuredWorkflowEntry>;
	scheduled?: (
		event: ScheduledEvent,
		env: PloyEnv,
		ctx: ExecutionContext,
	) => void | Promise<void>;
	email?: EmailHandler<PloyEnv>;
	auth?: AuthHooks<PloyEnv>;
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

		const failure = queueMessageFailureBody(
			await handlers.message(event, env, ctx),
			false,
		);
		if (failure) {
			return createResponse(failure, { status: 500 });
		}

		return createResponse({
			success: true,
			processed: true,
			messageId,
		});
	} catch (error) {
		const failure = queueMessageFailureBody(error, true);
		if (failure) {
			return createResponse(failure, { status: 500 });
		}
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
 * Handle workflow execution from the workflow dispatcher. A dispatch with the
 * suspendable header runs one new step and answers `{ suspended: true }` so
 * the emulator dispatches the next one, matching production.
 */
async function handleWorkflowExecution(request: Request): Promise<Response> {
	const apiUrl = process.env.PLOY_MOCK_SERVER_URL ?? "http://localhost:4003";
	const workflowName = request.headers.get("X-Ploy-Workflow-Name");
	const executionId = request.headers.get("X-Ploy-Execution-Id");
	const handlers = await getHandlers();
	if (!handlers?.workflows) {
		return createResponse(
			{ success: false, error: "No workflow handlers registered" },
			{ status: 404 },
		);
	}
	if (!workflowName || !executionId) {
		return createResponse(
			{ success: false, error: "Missing workflow headers" },
			{ status: 400 },
		);
	}
	const runtime = createWorkflowRuntime({
		post: (path, body) =>
			fetch(`${apiUrl}/workflow/${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
				signal: AbortSignal.timeout(15000),
			}),
		formatError: formatErrorForStorage,
	});
	try {
		const input: unknown = await request.json();
		const { env } = getPloyContext();
		const workflowEntry = handlers.workflows[workflowName];
		if (typeof workflowEntry?.handler !== "function") {
			const error = new Error(`Invalid or unknown workflow: ${workflowName}`);
			await runtime
				.executeWorkflow(
					executionId,
					() => {
						throw error;
					},
					input,
					env,
					0,
				)
				.catch((failure: unknown) => {
					if (
						failure instanceof Error &&
						failure.name === "WorkflowAcknowledgementError"
					) {
						throw failure;
					}
				});
			return createResponse(
				{ success: false, error: error.message },
				{ status: 400 },
			);
		}
		const output = await runtime.executeWorkflow(
			executionId,
			workflowEntry.handler,
			input,
			env,
			0,
			workflowEntry.onError,
			{
				suspendable:
					request.headers.get(WORKFLOW_SUSPENDABLE_HEADER) === "true",
			},
		);
		if (runtime.isSuspended(output)) {
			return createResponse({
				success: true,
				suspended: true,
				resumeAt: output.resumeAt,
			});
		}
		return createResponse({ success: true, output });
	} catch (error) {
		const acknowledgementPending =
			error instanceof Error && error.name === "WorkflowAcknowledgementError";
		return createResponse(
			{
				success: false,
				...(acknowledgementPending ? { acknowledgementPending: true } : {}),
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: acknowledgementPending ? 202 : 500 },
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
		hasEmailHandler: !!handlers?.email,
		workflowNames: handlers?.workflows ? Object.keys(handlers.workflows) : [],
	});
}

/**
 * POST handler - processes queue messages, workflow executions, cron
 * triggers, and received emails.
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

	if (request.headers.get("X-Ploy-Email-Trigger") === "true") {
		return await handleEmailTrigger(request);
	}

	if (request.headers.get(AUTH_HOOK_HEADER)) {
		return await handleAuthHook(request);
	}

	return createResponse(
		{ success: false, error: "Unknown request type" },
		{ status: 400 },
	);
}
/**
 * Run one of the `auth` hooks exported from ploy.ts for the emulator's auth
 * service, the same way the production wrapper does.
 */
async function handleAuthHook(request: Request): Promise<Response> {
	try {
		const { env, ctx: requestCtx } = getPloyContext();
		const ctx: ExecutionContext = requestCtx ?? {
			waitUntil: () => {},
			passThroughOnException: () => {},
		};
		return await runAuthHook(await getHandlers(), request, env, ctx);
	} catch (error) {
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
 * Handle a received email from `ploy dev`'s "Send test email". Mirrors the
 * production wrapper: the envelope arrives in `X-Ploy-Email-*` headers, the
 * raw message is the body, and reply()/forward() go to the emulator.
 */
async function handleEmailTrigger(request: Request): Promise<Response> {
	const handlers = await getHandlers();
	if (!handlers?.email) {
		return createResponse(
			{
				success: false,
				code: "no_email_handler",
				error:
					"No email handler registered. Export an email(message, env, ctx) handler to receive email.",
			},
			{ status: 501 },
		);
	}

	const apiUrl = process.env.PLOY_MOCK_SERVER_URL ?? "http://localhost:4003";
	const inbound = await createInboundEmailMessage(
		request,
		async (path, init) => {
			const response = await fetch(`${apiUrl}/email/${path}`, init);
			const data = (await response.json().catch(() => null)) as {
				code?: string;
				message?: string;
			} | null;
			if (!response.ok) {
				throw createEmailError(response.status, data);
			}
			return data;
		},
		createEmailError,
	);

	try {
		const { env, ctx: requestCtx } = getPloyContext();
		const ctx: ExecutionContext = requestCtx ?? {
			waitUntil: () => {},
			passThroughOnException: () => {},
		};
		await handlers.email(inbound.message, env, ctx);
		return createResponse(inbound.result());
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Ploy Handler] Email error:", error);
		return createResponse(
			{
				success: false,
				code: inbound.errorCode(error),
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}
