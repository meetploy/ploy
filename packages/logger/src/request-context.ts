import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Whether Ploy's own lines may name the request they are written for: "off"
 * for a project whose request logs are off, "undecided" while the project is
 * still being looked up.
 */
export type RequestLogMode = "full" | "off" | "undecided";

export interface RequestLogContext {
	requestId?: string;
	attemptId?: string;
	/** "full" if left out. */
	requestLogs?: RequestLogMode;
}

interface ActiveContext extends RequestLogContext {
	/** Lines written while undecided, in order. */
	waiting: ((requestLogs: "full" | "off") => void)[];
}

const activeContext = new AsyncLocalStorage<ActiveContext>();

export function withRequestLogContext<T>(
	context: RequestLogContext,
	callback: () => T,
): T {
	return activeContext.run({ ...context, waiting: [] }, callback);
}

/** The mode of the current request; "full" outside of one. */
export function requestLogMode(): RequestLogMode {
	return activeContext.getStore()?.requestLogs ?? "full";
}

/** The ids of the current request, which are empty unless it may be named. */
export function getRequestLogContext(): {
	requestId?: string;
	attemptId?: string;
} {
	const context = activeContext.getStore();
	return context && requestLogMode() === "full"
		? { requestId: context.requestId, attemptId: context.attemptId }
		: {};
}

/**
 * Decides how the current request is logged and writes the lines that waited
 * for it. "off" is final, and only an undecided request can become "full".
 */
export function decideRequestLogs(requestLogs: "full" | "off"): void {
	const context = activeContext.getStore();
	if (!context) {
		return;
	}
	if (requestLogs === "off" || context.requestLogs === "undecided") {
		context.requestLogs = requestLogs;
	}
	for (const write of context.waiting.splice(0)) {
		write(requestLogs);
	}
}

/** Keeps a line back until the current request is decided. */
export function waitForRequestLogs(
	write: (requestLogs: "full" | "off") => void,
): void {
	activeContext.getStore()?.waiting.push(write);
}

/** What a line may say besides its message when it must not name a request. */
const ANONYMOUS_FIELDS = new Set([
	"durationMs",
	"errorCode",
	"method",
	"route",
	"status",
]);

/**
 * Messages that name nothing and tell an outage apart from a bug. Every other
 * message is dropped: it can quote a query, a host or what the caller sent.
 */
const ANONYMOUS_ERROR_MESSAGES = new Set([
	"Command timed out",
	"Connection is closed.",
	"Connection terminated due to connection timeout",
	"Connection terminated unexpectedly",
	"fetch failed",
	"timeout exceeded when trying to connect",
]);

const LABEL = /^[A-Za-z0-9_]{1,60}$/;

function anonymousError(error: Error, depth = 0): object {
	const { code } = error as { code?: unknown };
	return {
		type: LABEL.test(error.name) ? error.name : "Error",
		...(typeof code === "string" && LABEL.test(code) ? { code } : {}),
		...(ANONYMOUS_ERROR_MESSAGES.has(error.message)
			? { message: error.message }
			: {}),
		// The frames without what comes before them, which repeats the message.
		stack: error.stack
			?.slice(
				Math.max(error.stack.indexOf(error.message), 0) + error.message.length,
			)
			.split("\n")
			.filter((line) => /^ {4}at \S.*:\d+:\d+\)?$/.test(line))
			.join("\n"),
		...(error.cause instanceof Error && depth < 3
			? { cause: anonymousError(error.cause, depth + 1) }
			: {}),
	};
}

/** The fields of a line that lead back to no request and no project. */
export function anonymousFields(extra: object | undefined): object {
	if (extra instanceof Error) {
		return { err: anonymousError(extra) };
	}
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(extra ?? {}) as [
		string,
		unknown,
	][]) {
		if (value instanceof Error) {
			fields[key] = anonymousError(value);
		} else if (
			ANONYMOUS_FIELDS.has(key) &&
			(typeof value === "number" ||
				(typeof value === "string" && (key === "route" || LABEL.test(value))))
		) {
			fields[key] = value;
		}
	}
	return fields;
}
