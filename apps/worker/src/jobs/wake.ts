import { setTimeout as delay } from "node:timers/promises";

import type { WorkerProcessId } from "@meetploy/cache";

const waiters = new Map<WorkerProcessId, AbortController>();
const pending = new Set<WorkerProcessId>();

/**
 * Asks the job's loop in this process to run now instead of sleeping out its
 * interval. A request made while the job is running makes it run once more
 * right after, so work that landed mid-run is not left for the next interval.
 * Repeated requests collapse into a single extra run.
 */
export function requestJobRun(name: WorkerProcessId): void {
	const waiter = waiters.get(name);
	if (waiter) {
		waiter.abort();
		return;
	}
	pending.add(name);
}

/**
 * Sleeps for `ms`, returning early when the worker stops (`stopSignal`) or a
 * run of the job was requested. Each request ends at most one wait, so a loop
 * that cannot run (disabled, lock held elsewhere) never spins on it.
 */
export async function waitForJobRun(
	name: WorkerProcessId,
	ms: number,
	stopSignal: AbortSignal,
): Promise<void> {
	if (pending.delete(name)) {
		return;
	}
	const controller = new AbortController();
	waiters.set(name, controller);
	try {
		await delay(ms, undefined, {
			signal: AbortSignal.any([stopSignal, controller.signal]),
		});
	} catch (error) {
		if (!(error instanceof Error && error.name === "AbortError")) {
			throw error;
		}
	} finally {
		if (waiters.get(name) === controller) {
			waiters.delete(name);
		}
	}
}
