import { AsyncLocalStorage } from "node:async_hooks";

import type { RequestLogsState } from "./request-logs.js";

interface ReportContext {
	/** Not set while the setting of the request is still being looked up. */
	requestLogs?: RequestLogsState;
	waiting: ((requestLogs: RequestLogsState) => void)[];
}

const context = new AsyncLocalStorage<ReportContext>();

/** Runs a request whose lines wait until {@link decideReports} is called. */
export async function withReports<T>(callback: () => Promise<T>): Promise<T> {
	return await context.run({ waiting: [] }, async () => {
		try {
			return await callback();
		} finally {
			if (context.getStore()?.requestLogs === undefined) {
				decideReports("unknown");
			}
		}
	});
}

/** Decides how the current request is reported and writes what waited for it. */
export function decideReports(requestLogs: RequestLogsState): void {
	const store = context.getStore();
	if (!store) {
		return;
	}
	store.requestLogs = requestLogs;
	for (const write of store.waiting.splice(0)) {
		write(requestLogs);
	}
}

/** Only what kind of error it was: its message can name a file or a host. */
export function errorType(error: unknown): string {
	const name = error instanceof Error ? error.name : typeof error;
	return /^\w{1,60}$/.test(name) ? name : "Error";
}

/**
 * Writes a line of the handler about the current request. Unless its request
 * logs are "full", the line consists of `anonymous`, which must be a fixed
 * text, and the type of `error`.
 */
export function report(
	level: "warn" | "error",
	anonymous: string,
	full: unknown[],
	error?: unknown,
): void {
	const write = (requestLogs: RequestLogsState) => {
		// eslint-disable-next-line no-console
		console[level](
			...(requestLogs === "full"
				? full
				: [anonymous, ...(error === undefined ? [] : [errorType(error)])]),
		);
	};
	const store = context.getStore();
	if (store && store.requestLogs === undefined) {
		store.waiting.push(write);
	} else {
		write(store?.requestLogs ?? "full");
	}
}
