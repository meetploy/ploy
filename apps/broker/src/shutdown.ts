import { logger } from "@meetploy/logger";

import type { IncomingMessage, Server, ServerResponse } from "node:http";

/**
 * Upper limit for the whole shutdown, counted from the first signal. Every wait
 * below is a part of it, and the process exits when it is used up. The time the
 * process manager waits before it kills the broker (Kubernetes
 * `terminationGracePeriodSeconds`, Compose `stop_grace_period`) must be longer
 * than this, or the wait for running work is cut short: use 60 seconds.
 */
export const SHUTDOWN_BUDGET_MS = 45_000;
/** Kept back from the budget to settle unfinished work and flush traces. */
const FINISH_RESERVE_MS = 5_000;
/** Longest wait for the trace flush, part of the reserve. */
const FLUSH_WAIT_MS = 3_000;
/** Longest wait for running work once the listener is closed. */
const WORK_WAIT_MS = 30_000;
/** Longest drain, so that some of the budget is left for running work. */
export const MAX_DRAIN_SECONDS = 30;
/** A connection that has sent no request this long after closing is dropped. */
const SILENT_CONNECTION_GRACE_MS = 1_000;

/**
 * `BROKER_DRAIN_SECONDS`: how long the broker keeps answering calls after
 * SIGTERM. Set it where the next instance starts before this one stops. An
 * invalid value is reported and counts as 0, which closes the listener at once; a
 * value above the longest drain counts as that.
 */
export function resolveDrainSeconds(
	env: Record<string, string | undefined>,
): number {
	const raw = env.BROKER_DRAIN_SECONDS?.trim();
	if (!raw) {
		return 0;
	}
	const seconds = /^\d+$/.test(raw) ? Number(raw) : NaN;
	if (seconds > MAX_DRAIN_SECONDS) {
		logger.warn("BROKER_DRAIN_SECONDS is too high, using the maximum", {
			value: raw,
			maximum: MAX_DRAIN_SECONDS,
		});
		return MAX_DRAIN_SECONDS;
	}
	if (Number.isNaN(seconds)) {
		logger.error("Invalid BROKER_DRAIN_SECONDS, not draining on shutdown", {
			value: raw,
			allowed: `whole seconds from 0 to ${String(MAX_DRAIN_SECONDS)}`,
		});
		return 0;
	}
	return seconds;
}

/** When the listener closes and when waiting for work ends, after the signal. */
export function shutdownSchedule(drainSeconds: number): {
	closeMs: number;
	workDeadlineMs: number;
} {
	const closeMs = drainSeconds * 1000;
	return {
		closeMs,
		workDeadlineMs: Math.min(
			closeMs + WORK_WAIT_MS,
			SHUTDOWN_BUDGET_MS - FINISH_RESERVE_MS,
		),
	};
}

export interface OpenCalls {
	/** From now on every answer ends its connection, so callers reconnect. */
	endConnections: () => void;
	/** Closes the listener and every idle connection. */
	stopAccepting: () => void;
	/** Resolves when the calls that are still open after closing have ended. */
	ended: () => Promise<void>;
}

export function trackOpenCalls(server: Server): OpenCalls {
	const open = new Set<ServerResponse>();
	let ending = false;
	let closed: Promise<void> | undefined;

	server.prependListener(
		"request",
		(_request: IncomingMessage, response: ServerResponse) => {
			open.add(response);
			response.once("close", () => open.delete(response));
			if (ending) {
				response.shouldKeepAlive = false;
			}
		},
	);

	return {
		endConnections() {
			ending = true;
			for (const response of open) {
				if (!response.headersSent) {
					response.shouldKeepAlive = false;
				}
			}
		},
		stopAccepting() {
			// Node also closes the idle keep-alive connections here.
			closed ??= new Promise((resolve) => {
				server.close(() => resolve());
			});
		},
		async ended() {
			let allClosed = false;
			void closed?.then(() => {
				allClosed = true;
			});
			// The process exits by itself, so connections that never send a request
			// need no closing; they only must not count as open calls.
			const graceEnd = Date.now() + SILENT_CONNECTION_GRACE_MS;
			do {
				server.closeIdleConnections();
				await sleep(50);
			} while (!allClosed && (open.size > 0 || Date.now() < graceEnd));
		},
	};
}

export async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

export interface ShutdownPlan {
	drainSeconds: number;
	calls: OpenCalls;
	/**
	 * Stops claiming, synchronously, and resolves when the work to wait for has
	 * ended. `waitForWork` is false without a drain: the next instance is then
	 * waiting for this one to exit.
	 */
	stopWork: (options: { waitForWork: boolean }) => Promise<unknown>;
	/** Settles what happens to workflows that are still running. */
	releaseWork: () => Promise<void>;
	/** Closes connections and flushes telemetry, after the last call. */
	finish: () => Promise<void>;
	exit: (code: number) => void;
}

/**
 * Returns the signal handler. In order: stop claiming work, keep answering calls
 * for the drain, close the listener, wait for running work (and, with a drain,
 * for open calls) until the deadline, settle what is left, exit with 0. Exits
 * with 1 if the budget runs out or a step fails. Later signals change nothing.
 */
export function createShutdown(plan: ShutdownPlan): (signal: string) => void {
	let started = false;

	async function run(signal: string): Promise<void> {
		const startedAt = Date.now();
		const remaining = (deadlineMs: number) =>
			Math.max(0, startedAt + deadlineMs - Date.now());
		const { closeMs, workDeadlineMs } = shutdownSchedule(plan.drainSeconds);
		const draining = closeMs > 0;
		logger.info(`${signal} received, starting graceful shutdown`, {
			drainSeconds: plan.drainSeconds,
		});

		const work = plan.stopWork({ waitForWork: draining });
		// Observed below; a failure during the drain must not go unhandled.
		work.catch(() => undefined);
		plan.calls.endConnections();
		if (draining) {
			await sleep(remaining(closeMs));
		}
		plan.calls.stopAccepting();
		logger.info("Listener closed, waiting for running work");

		const finished = await Promise.race([
			Promise.all([work, draining ? plan.calls.ended() : undefined]).then(
				() => true,
			),
			sleep(remaining(workDeadlineMs)).then(() => false),
		]);
		if (!finished) {
			logger.warn("Shutdown deadline reached with work still running");
		}

		await plan.releaseWork();
		// An unreachable trace backend must not hold the exit.
		const flushed = await Promise.race([
			plan.finish().then(() => true),
			sleep(FLUSH_WAIT_MS).then(() => false),
		]);
		if (!flushed) {
			logger.warn("Trace flush took too long, exiting without it");
		}
		logger.info("Graceful shutdown complete", {
			durationMs: Date.now() - startedAt,
		});
	}

	return (signal) => {
		if (started) {
			logger.info(`${signal} received, shutdown already running`);
			return;
		}
		started = true;
		setTimeout(() => {
			logger.error("Shutdown budget used up, exiting", {
				budgetMs: SHUTDOWN_BUDGET_MS,
			});
			plan.exit(1);
		}, SHUTDOWN_BUDGET_MS);
		run(signal).then(
			() => plan.exit(0),
			(error: unknown) => {
				logger.error(
					"Graceful shutdown failed",
					error instanceof Error ? error : new Error(String(error)),
				);
				plan.exit(1);
			},
		);
	};
}
