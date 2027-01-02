import { acquireLock, releaseLock, renewLock } from "@meetploy/db";
import { logger } from "@meetploy/logger";

/** An instance that dies without releasing the lease blocks the next this long. */
export const LEASE_MS = 60_000;
export const LEASE_CHECK_MS = 20_000;

/**
 * Runs the sweepers on one service instance at a time. The holder keeps the
 * lease until its process exits, not only until its last job ends: requests it
 * still drains are counted in its memory alone, and a sweeper elsewhere could
 * suspend a machine underneath them.
 */
export function startBackgroundWork(
	leaseKey = "sandbox:background",
	checkMs = LEASE_CHECK_MS,
) {
	let owner: string | null = null;
	let heldUntil = 0;
	let checking: Promise<void> | undefined;
	let isReleased = false;
	const jobTimers: NodeJS.Timeout[] = [];
	const running = new Set<Promise<void>>();

	const checkLease = async () => {
		// Counted from before the query, so this never outlasts the stored lease.
		const askedAt = Date.now();
		if (owner && !(await renewLock(leaseKey, owner))) {
			logger.warn("Sandbox background lease lost");
			owner = null;
			heldUntil = 0;
		}
		if (!owner && !isReleased) {
			owner = await acquireLock(leaseKey, LEASE_MS / 60_000);
			if (owner) {
				logger.info("Sandbox background lease acquired");
			}
		}
		if (owner) {
			heldUntil = askedAt + LEASE_MS;
		}
	};
	const check = () => {
		checking ??= checkLease()
			.catch((error: unknown) => {
				logger.warn("Sandbox background lease check failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				checking = undefined;
			});
	};
	check();
	const leaseTimer = setInterval(check, checkMs);
	leaseTimer.unref();

	return {
		/** Run a job every `intervalMs` while holding the lease, never overlapping itself. */
		every(name: string, intervalMs: number, task: () => Promise<number>) {
			let isRunning = false;
			const timer = setInterval(() => {
				if (isRunning || Date.now() >= heldUntil) {
					return;
				}
				isRunning = true;
				const run = task()
					.then((count) => {
						if (count > 0) {
							logger.info(`Sandbox ${name}`, { count });
						}
					})
					.catch((error: unknown) => {
						logger.error(`Sandbox ${name} failed`, {
							error: error instanceof Error ? error.message : String(error),
						});
					})
					.finally(() => {
						isRunning = false;
						running.delete(run);
					});
				running.add(run);
			}, intervalMs);
			timer.unref();
			jobTimers.push(timer);
		},
		/** Start no more jobs; resolves once the running ones ended. Keeps the lease. */
		async stop() {
			for (const timer of jobTimers) {
				clearInterval(timer);
			}
			await Promise.all(running);
		},
		/** Let another instance take over. Only right before the process exits. */
		async release() {
			isReleased = true;
			clearInterval(leaseTimer);
			await checking;
			heldUntil = 0;
			if (owner) {
				await releaseLock(leaseKey, owner);
				owner = null;
			}
		},
	};
}
