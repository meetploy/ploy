import { drainRequestCounters } from "@/services/request-counters.js";

import { isWorkerProcessEnabled } from "@meetploy/cache";
import { logger } from "@meetploy/logger";
import { createRetryGate } from "@meetploy/tools";

const DRAIN_INTERVAL_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
/** What the last drain may take of the 15 seconds the worker has to stop. */
const STOP_TIMEOUT_MS = 5_000;

const gate = createRetryGate({ maxMs: MAX_BACKOFF_MS });

let interval: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;
let stopSignal: AbortSignal | undefined;

async function drain(): Promise<void> {
	if (gate.shouldWait()) {
		return;
	}
	try {
		// Counted requests take the place of request logs, so they share their
		// kill switch.
		if (await isWorkerProcessEnabled("request-log-queue")) {
			await drainRequestCounters(stopSignal);
		}
		gate.succeed("Request counter processing recovered");
	} catch (error) {
		gate.fail("Error processing request counters", error);
	}
}

async function drainUnlessRunning(): Promise<void> {
	running ??= drain().finally(() => {
		running = null;
	});
	await running;
}

export function startRequestCounterProcessor(): void {
	stopSignal = undefined;
	interval ??= setInterval(() => {
		void drainUnlessRunning();
	}, DRAIN_INTERVAL_MS);
	logger.info("Request counter processor started");
}

/**
 * Stops the processor and stores what was counted until now, as far as there
 * is time. What is left stays in Redis for the next worker.
 */
export async function stopRequestCounterProcessor(): Promise<void> {
	if (!interval) {
		return;
	}
	clearInterval(interval);
	interval = null;
	const signal = AbortSignal.timeout(STOP_TIMEOUT_MS);
	stopSignal = signal;
	const drained = (async () => {
		await running;
		await drainUnlessRunning();
		return true;
	})();
	const timedOut = new Promise<false>((resolve) => {
		signal.addEventListener("abort", () => resolve(false), { once: true });
	});
	if (await Promise.race([drained, timedOut])) {
		logger.info("Request counter processor stopped");
	} else {
		logger.warn("Request counters left for the next worker");
	}
}
