import { setTimeout as delay } from "node:timers/promises";

import type { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Open-ended streams (interactive exec and log tails) can stay open for the
 * whole life of a sandbox session; shutdown must not wait for them.
 */
const OPEN_ENDED = /\/(exec-stream|processes\/logs-stream)(\?|$)/;

export interface InFlightRequests {
	readonly count: number;
	/** Resolves true once no tracked request is in flight, false on timeout. */
	idle: (timeoutMs: number) => Promise<boolean>;
}

/**
 * Counts in-flight requests, including streamed responses (an artifact
 * download stays in flight until its last byte is written or the client goes
 * away), so shutdown can let transfers finish before the process exits.
 */
export function trackInFlightRequests(server: EventEmitter): InFlightRequests {
	let count = 0;
	const waiters = new Set<() => void>();
	server.on("request", (request: IncomingMessage, response: ServerResponse) => {
		if (OPEN_ENDED.test(request.url ?? "")) {
			return;
		}
		count++;
		response.once("close", () => {
			count--;
			if (count === 0) {
				for (const wake of waiters) {
					wake();
				}
			}
		});
	});
	return {
		get count() {
			return count;
		},
		async idle(timeoutMs) {
			if (count === 0) {
				return true;
			}
			return await new Promise<boolean>((resolve) => {
				const done = (drained: boolean) => {
					clearTimeout(timer);
					waiters.delete(wake);
					resolve(drained);
				};
				const wake = () => done(true);
				const timer = setTimeout(() => done(false), timeoutMs);
				waiters.add(wake);
			});
		},
	};
}

/** How long callers may still be sent here after the shutdown began. */
const SETTLE_MS = 10_000;

/**
 * Serve on for `settleMs` even when idle, since callers learn only after a
 * moment that this instance leaves, then until the requests in flight finish.
 * Every answer closes its connection, so the next call goes to another
 * instance. Resolves false if `timeoutMs`, which covers both, runs out.
 */
export async function drainServer(
	server: EventEmitter,
	inFlight: InFlightRequests,
	timeoutMs: number,
	settleMs = SETTLE_MS,
): Promise<boolean> {
	server.prependListener(
		"request",
		(_request: IncomingMessage, response: ServerResponse) => {
			response.setHeader("Connection", "close");
		},
	);
	const settle = Math.min(settleMs, timeoutMs);
	await delay(settle);
	return await inFlight.idle(timeoutMs - settle);
}

/** Wait for `work`, but at most `timeoutMs`. */
export async function within(
	work: Promise<void> | undefined,
	timeoutMs: number,
): Promise<void> {
	await Promise.race([work, delay(Math.max(0, timeoutMs))]);
}
