import { drainRequestCounters } from "@/services/request-counters.js";

import { isWorkerProcessEnabled } from "@meetploy/cache";
import { logger } from "@meetploy/logger";
import { createRetryGate } from "@meetploy/tools";

const DRAIN_INTERVAL_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

const gate = createRetryGate({ maxMs: MAX_BACKOFF_MS });

let interval: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;

async function drain(): Promise<void> {
	if (gate.shouldWait()) {
		return;
	}
	try {
		// Counted requests take the place of request logs, so they share their
		// kill switch.
		if (await isWorkerProcessEnabled("request-log-queue")) {
			await drainRequestCounters();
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
	interval ??= setInterval(() => {
		void drainUnlessRunning();
	}, DRAIN_INTERVAL_MS);
	logger.info("Request counter processor started");
}

/** Stops the processor and stores what was counted until now. */
export async function stopRequestCounterProcessor(): Promise<void> {
	if (!interval) {
		return;
	}
	clearInterval(interval);
	interval = null;
	await running;
	await drainUnlessRunning();
	logger.info("Request counter processor stopped");
}
