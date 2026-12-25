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
	const due = await db.query.authSignInRecordStore.findMany({
		where: { nextCleanupAt: { lte: now } },
		orderBy: { nextCleanupAt: "asc" },
		limit: BATCH_SIZE,
	});
	for (const { projectId, databaseId } of due) {
		const isStore = and(
			eq(stores.projectId, projectId),
			eq(stores.databaseId, databaseId),
		);
		const lease = new Date(now.getTime() + LEASE_MS);
		// Matches nothing once a settings change moved the next cleanup.
		const isLeased = and(isStore, eq(stores.nextCleanupAt, lease));
		const claimed = await db
			.update(stores)
			.set({ nextCleanupAt: lease })
			.where(and(isStore, lte(stores.nextCleanupAt, now)))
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
			const result = await cleanupSignInRecords(
				databaseStore(databaseId),
				projectId,
				since ? signInRecordsKeptFrom(since, now) : null,
			);
			// A stopped project is forgotten only once a later run finds nothing, so
			// a record written while the others were deleted does not stay.
			if (result === "empty" && !since) {
				await db.delete(stores).where(isLeased);
			} else {
				await db
					.update(stores)
					.set({
						nextCleanupAt:
							result === "partial"
								? now
								: new Date(now.getTime() + STORE_INTERVAL_MS),
					})
					.where(isLeased);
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
