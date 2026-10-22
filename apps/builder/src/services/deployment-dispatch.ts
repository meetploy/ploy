import type { Semaphore } from "./lock-manager.js";

export interface DispatchOptions<T> {
	/** Slots for builds that run on our own hardware. */
	localSlots: Semaphore;
	/** Deployments this process has started and not finished yet. */
	inFlight: Set<string>;
	/** Hosted builds (Boat) take no local slot, so they never queue here. */
	isHosted: (deployment: T) => boolean;
	/** Runs the deployment; should not reject. */
	run: (deployment: T) => Promise<void>;
}

/**
 * Start every pending deployment that can run now, in queue order. Hosted
 * builds start immediately; local builds (on the builder host or a self-hosted
 * Docker sandbox) only while a local slot is free, otherwise they stay pending
 * for a later poll. Returns how many were started.
 */
export function dispatchDeployments<T extends { id: string }>(
	pending: readonly T[],
	options: DispatchOptions<T>,
): number {
	const { localSlots, inFlight, isHosted, run } = options;
	let started = 0;
	for (const deployment of pending) {
		if (inFlight.has(deployment.id)) {
			continue;
		}
		const hosted = isHosted(deployment);
		if (!hosted && !localSlots.tryAcquire()) {
			continue;
		}
		inFlight.add(deployment.id);
		started++;
		void run(deployment)
			.catch(() => undefined)
			.finally(() => {
				inFlight.delete(deployment.id);
				if (!hosted) {
					localSlots.release();
				}
			});
	}
	return started;
}
