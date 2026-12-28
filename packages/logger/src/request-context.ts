import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Whether Ploy's own lines may name the request they are written for: "off"
 * for a project whose request logs are off, "undecided" while the project is
 * still being looked up.
 */
export type RequestLogMode = "full" | "off" | "undecided";

interface RequestLogContext {
	requestId?: string;
	attemptId?: string;
	/** "full" if left out. */
	requestLogs?: RequestLogMode;
}

const activeContext = new AsyncLocalStorage<
	RequestLogContext & { waiting: (() => void)[] }
>();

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

/** Decides how the current request is logged. "off" is final. */
export function decideRequestLogs(requestLogs: "full" | "off"): void {
	const context = activeContext.getStore();
	if (!context) {
		return;
	}
	if (requestLogs === "off" || context.requestLogs === "undecided") {
		context.requestLogs = requestLogs;
	}
	for (const write of context.waiting.splice(0)) {
		write();
	}
}

/** Keeps a line back until the current request is decided. */
export function waitForRequestLogs(write: () => void): void {
	activeContext.getStore()?.waiting.push(write);
}

const ANONYMOUS_FIELDS = [
	"durationMs",
	"errorCode",
	"method",
	"route",
	"status",
];

/**
 * What a line may say besides its message when it must not name a request.
 * The text of an error can quote a query, a host or what the caller sent.
 */
export function anonymousFields(extra: object = {}): object {
	const fields = Object.entries(extra).filter(([key]) =>
		ANONYMOUS_FIELDS.includes(key),
	);
	const error = [extra, ...(Object.values(extra) as unknown[])].find(
		(value) => value instanceof Error,
	) as (Error & { code?: unknown }) | undefined;
	const cause = error?.cause as { code?: unknown } | undefined;
	return {
		...Object.fromEntries(fields),
		...(error && {
			err: { type: error.name, code: error.code ?? cause?.code },
		}),
	};
}
