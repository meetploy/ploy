import { databaseStore } from "@/routes/auth/index.js";

import { and, db, eq, lte, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	cleanupSignInRecords,
	signInRecordsKeptFrom,
} from "@meetploy/tools/auth";

const RUN_INTERVAL_MS = 5 * 60 * 1000;
const STORE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** How long a claimed store is left alone, and when a failed run retries. */
const LEASE_MS = 15 * 60 * 1000;
const BATCH_SIZE = 50;

/**
 * Delete the expired sign-in records of every project that keeps them, and all
 * records of projects that stopped or dropped auth, whether or not anyone signs
 * in. Runs here and not in the worker because only services with `DB_URL` reach
 * the auth databases. Moving `nextCleanupAt` claims a store, so replicas do not
 * repeat each other's work.
 */
export async function runSignInRecordCleanup(now = new Date()): Promise<void> {
	const { authSignInRecordStore: stores } = tables;
	const due = await db
		.select()
		.from(stores)
		.where(lte(stores.nextCleanupAt, now))
		.orderBy(stores.nextCleanupAt)
		.limit(BATCH_SIZE);
	for (const { projectId, databaseId, nextCleanupAt } of due) {
		// Matches nothing once another replica or a settings change got there first.
		const unchangedSince = (time: Date) =>
			and(
				eq(stores.projectId, projectId),
				eq(stores.databaseId, databaseId),
				eq(stores.nextCleanupAt, time),
			);
		const lease = new Date(now.getTime() + LEASE_MS);
		const claimed = await db
			.update(stores)
			.set({ nextCleanupAt: lease })
			.where(unchangedSince(nextCleanupAt))
			.returning({ projectId: stores.projectId });
		if (claimed.length === 0) {
			continue;
		}
		try {
			const binding = await db.query.projectAuthBinding.findFirst({
				where: { projectId, databaseId },
				columns: { signInRecordsSince: true },
			});
			const since = binding?.signInRecordsSince ?? null;
			const done = await cleanupSignInRecords(
				databaseStore(databaseId),
				projectId,
				since ? signInRecordsKeptFrom(since, now) : null,
			);
			if (done && !since) {
				await db.delete(stores).where(unchangedSince(lease));
			} else {
				await db
					.update(stores)
					.set({
						nextCleanupAt: done
							? new Date(now.getTime() + STORE_INTERVAL_MS)
							: now,
					})
					.where(unchangedSince(lease));
			}
		} catch (error) {
			logger.warn("Sign-in record cleanup failed, retrying later", {
				projectId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

export function startSignInRecordCleanup(): void {
	let running = false;
	const run = async () => {
		if (running) {
			return;
		}
		running = true;
		try {
			await runSignInRecordCleanup();
		} catch (error) {
			logger.warn("Sign-in record cleanup could not start", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			running = false;
		}
	};
	setInterval(() => void run(), RUN_INTERVAL_MS).unref();
	void run();
}
