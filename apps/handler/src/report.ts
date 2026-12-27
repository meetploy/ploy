import { AsyncLocalStorage } from "node:async_hooks";

import { formatError } from "@/error.js";

import type { RequestLogsState } from "./request-logs.js";

const context = new AsyncLocalStorage<{ requestLogs: RequestLogsState }>();

/** Runs a request that no line may describe until {@link decideReports}. */
export async function withReports<T>(callback: () => Promise<T>): Promise<T> {
	return await context.run({ requestLogs: "unknown" }, callback);
}

/** Says how the current request may be reported from now on. */
export function decideReports(requestLogs: RequestLogsState): void {
	const store = context.getStore();
	if (store) {
		store.requestLogs = requestLogs;
	}
}

/**
 * Writes a line of the handler about the current request. Unless its request
 * logs are "full", only `text` and the type of the error are written: an error
 * and the details can name a file or a host.
 */
export function report(
	level: "warn" | "error",
	text: string,
	error?: unknown,
	details?: object,
): void {
	const isFull = (context.getStore()?.requestLogs ?? "full") === "full";
	const type = error instanceof Error ? error.name : "Error";
	// eslint-disable-next-line no-console
	console[level](
		text,
		...(error === undefined ? [] : [isFull ? formatError(error) : type]),
		...(isFull && details ? [details] : []),
	);
}
