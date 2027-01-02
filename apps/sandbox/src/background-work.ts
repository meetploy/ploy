import { randomUUID } from "node:crypto";

import { acquireLock, db, releaseLock, renewLock } from "@meetploy/db";
import { logger } from "@meetploy/logger";

/** An instance that dies blocks the sweepers of the next one this long. */
export const LEASE_MS = 60_000;
export const LEASE_CHECK_MS = 20_000;

/**
 * Runs the sweepers on one service instance at a time. The holder keeps the
 * lease until its process exits, not only until its last job ends: requests it
 * still drains are counted in its memory alone, and a sweeper elsewhere could
 * suspend a machine underneath them.
 *
 * With two releases in quick succession a second instance drains without the
 * lease. So each draining instance also keeps a row of its own, and no job
 * starts anywhere while a fresh one exists.
 */
export function startBackgroundWork(
	leaseKey = "sandbox:background",
	checkMs = LEASE_CHECK_MS,
) {
	let owner: string | null = null;
	let heldUntil = 0;
	let checking: Promise<void> | undefined;
	let isStopped = false;
	let isReleased = false;
	const drainingPrefix = `${leaseKey}:draining:`;
	const drainingKey = `${drainingPrefix}${randomUUID()}`;
	let drainingOwner: string | null = null;
	let marking: Promise<void> | undefined;
	const jobTimers: NodeJS.Timeout[] = [];
	const running = new Set<Promise<void>>();

	const renewDraining = async () => {
		try {
			if (!drainingOwner || !(await renewLock(drainingKey, drainingOwner))) {
				drainingOwner = await acquireLock(drainingKey, LEASE_MS / 60_000);
			}
		} catch (error) {
			logger.warn("Could not mark the sandbox service as draining", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const markDraining = async () => {
		marking ??= renewDraining().finally(() => {
			marking = undefined;
		});
		await marking;
	};
	const isAnyDraining = async () => {
		const rows = await db.query.lock.findMany({
			where: { key: { like: `${drainingPrefix}%` } },
		});
		const expiredBefore = Date.now() - LEASE_MS;
		let isDraining = false;
		for (const row of rows) {
			if (row.updatedAt.getTime() >= expiredBefore) {
				isDraining = true;
			} else if (row.owner) {
				// Its instance died. One that lives after all marks itself again.
				await releaseLock(row.key, row.owner);
			}
		}
		return isDraining;
	};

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
		checking ??= Promise.all([
			checkLease(),
			isStopped && !isReleased ? markDraining() : undefined,
		])
			.then(() => undefined)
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
				const run = isAnyDraining()
					.then(async (isDraining) => {
						if (isDraining) {
							logger.info(`Sandbox ${name} waits for a draining instance`);
							return 0;
						}
						return isStopped || Date.now() >= heldUntil ? 0 : await task();
					})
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
			isStopped = true;
			const marked = markDraining();
			for (const timer of jobTimers) {
				clearInterval(timer);
			}
			await Promise.all([marked, ...running]);
		},
		/** Let another instance take over. Only right before the process exits. */
		async release() {
			isReleased = true;
			clearInterval(leaseTimer);
			await Promise.all([checking, marking]);
			heldUntil = 0;
			if (drainingOwner) {
				await releaseLock(drainingKey, drainingOwner);
				drainingOwner = null;
			}
			if (owner) {
				await releaseLock(leaseKey, owner);
				owner = null;
			}
		},
	};
}
