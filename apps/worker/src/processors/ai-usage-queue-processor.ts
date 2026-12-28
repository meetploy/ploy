import {
	acknowledgeAIUsage,
	consumeAIUsage,
	initAIUsageStream,
} from "@meetploy/cache";
import { createRetryGate, persistAIUsage } from "@meetploy/tools";

const gate = createRetryGate({ maxMs: 120_000 });
/**
 * What a round may still take of the 15 seconds the worker has to stop. It
 * handles up to 200 events one after the other. The rest stays in the stream,
 * where another worker claims it.
 */
const STOP_TIMEOUT_MS = 8_000;
let interval: ReturnType<typeof setInterval> | undefined;
let active: Promise<void> | undefined;
let deadline = Infinity;

export async function processAIUsageQueue(): Promise<void> {
	if (active) {
		return await active;
	}
	if (gate.shouldWait()) {
		return;
	}
	active = (async () => {
		try {
			await initAIUsageStream();
			for (const pending of [true, false]) {
				const entries = await consumeAIUsage(pending);
				for (const entry of entries) {
					if (Date.now() >= deadline) {
						return;
					}
					await persistAIUsage(entry.event);
					await acknowledgeAIUsage(entry.streamId);
				}
			}
			gate.succeed("AI usage queue recovered");
		} catch {
			gate.fail(
				"AI usage queue processing failed",
				new Error("AI usage persistence unavailable"),
			);
		}
	})();
	try {
		await active;
	} finally {
		active = undefined;
	}
}

export function startAIUsageQueueProcessor(): void {
	if (interval) {
		return;
	}
	deadline = Infinity;
	interval = setInterval(() => {
		void processAIUsageQueue();
	}, 1000);
	void processAIUsageQueue();
}

export async function stopAIUsageQueueProcessor(): Promise<void> {
	clearInterval(interval);
	interval = undefined;
	deadline = Date.now() + STOP_TIMEOUT_MS;
	await active;
}
