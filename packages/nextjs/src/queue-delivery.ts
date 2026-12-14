/**
 * The queue delivery protocol shared by every place a queue message is
 * delivered to a worker (the production handler, the generated worker wrapper
 * and the Next.js dev handler) and every place that reads the result (the
 * production broker, the emulator and the Next.js dev queue processor).
 *
 * The wrappers embed queueMessageFailureBody as source text via
 * Function.prototype.toString(), so it must stay self-contained: no imports and
 * no references to module scope, which a bundler may rename. The Next.js
 * package cannot depend on this package at runtime, so its build copies this
 * file to packages/nextjs/src/queue-delivery.ts.
 */

/**
 * The longest delay a queue handler may ask for before its message is
 * redelivered: 12 hours. Longer requests are shortened to it.
 */
export const QUEUE_MAX_RETRY_DELAY_MS = 12 * 60 * 60 * 1000;

/** Why a queue message delivery failed, and what the handler asked for. */
export interface QueueDeliveryFailure {
	error: string;
	/** Redeliver after this many milliseconds instead of the queue's backoff. */
	retryDelayMs?: number;
	/** Dead-letter the message now instead of retrying it. */
	deadLetter?: boolean;
}

/**
 * The failure body a wrapper answers when a queue handler asked for a retry
 * or a dead-letter, or `null` for any other outcome, which the wrapper answers
 * as before. The outcome is the handler's return value or, when `thrown`, the
 * error it threw. A QueueMessageResult (`{ action: "retry", delayMs?, reason? }`
 * or `{ action: "deadLetter", reason? }`) is returned as is, or attached to a
 * thrown error under `Symbol.for("ploy.queue.result")`.
 */
export function queueMessageFailureBody(
	outcome: unknown,
	thrown: boolean,
): {
	success: false;
	error: string;
	retryDelayMs?: number;
	deadLetter?: true;
} | null {
	let result: unknown = outcome;
	if (thrown) {
		result =
			outcome !== null && typeof outcome === "object"
				? (outcome as Record<symbol, unknown>)[Symbol.for("ploy.queue.result")]
				: undefined;
	}
	if (result !== null && typeof result === "object") {
		const control = result as {
			action?: unknown;
			delayMs?: unknown;
			reason?: unknown;
		};
		const reason =
			typeof control.reason === "string" && control.reason
				? control.reason
				: undefined;
		if (control.action === "deadLetter") {
			return {
				success: false,
				error: reason ?? "Dead-lettered by the queue handler",
				deadLetter: true,
			};
		}
		if (control.action === "retry") {
			const body: { success: false; error: string; retryDelayMs?: number } = {
				success: false,
				error: reason ?? "Retry requested by the queue handler",
			};
			if (
				typeof control.delayMs === "number" &&
				Number.isFinite(control.delayMs) &&
				control.delayMs >= 0
			) {
				body.retryDelayMs = control.delayMs;
			}
			return body;
		}
	}
	return null;
}

/**
 * Reads what a handler asked for in a failure body: a retry after a delay,
 * clamped to QUEUE_MAX_RETRY_DELAY_MS, or an immediate dead-letter. Bodies of
 * workers that predate these fields yield `null`.
 */
function queueDeliveryControl(
	body: Record<string, unknown> | null,
): QueueDeliveryFailure | null {
	if (!body || body.success !== false) {
		return null;
	}
	const reason =
		typeof body.error === "string" && body.error ? body.error : undefined;
	if (body.deadLetter === true) {
		return {
			error: reason ?? "Dead-lettered by the queue handler",
			deadLetter: true,
		};
	}
	if (
		typeof body.retryDelayMs === "number" &&
		Number.isFinite(body.retryDelayMs)
	) {
		return {
			error: reason ?? "Retry requested by the queue handler",
			retryDelayMs: Math.min(
				Math.max(Math.round(body.retryDelayMs), 0),
				QUEUE_MAX_RETRY_DELAY_MS,
			),
		};
	}
	return null;
}

/**
 * Reads why a queue message delivery failed, or `null` when the worker handled
 * the message. A non-2xx status, a body that is not JSON, or a JSON body
 * without a truthy `success` is a failure. A failure body may ask for a retry
 * delay (`retryDelayMs`) or an immediate dead-letter (`deadLetter: true`).
 */
export async function readQueueDelivery(
	response: Response,
): Promise<QueueDeliveryFailure | null> {
	const text = await response.text();

	let result: unknown;
	let parseError: string | null = null;
	try {
		result = JSON.parse(text);
	} catch (err) {
		parseError = err instanceof Error ? err.message : String(err);
	}
	const body =
		typeof result === "object" && result !== null && !Array.isArray(result)
			? (result as Record<string, unknown>)
			: null;
	const control = queueDeliveryControl(body);
	if (control) {
		return control;
	}

	if (!response.ok) {
		return { error: `Handler returned ${String(response.status)}: ${text}` };
	}
	if (parseError !== null) {
		return { error: `Handler returned an invalid response: ${parseError}` };
	}
	if (body && "success" in body) {
		if (body.success) {
			return null;
		}
		if (typeof body.error === "string" && body.error) {
			return { error: body.error };
		}
	}
	return { error: "Message processing failed" };
}
