/**
 * Machines that Boat refused to delete with Ploy's key. Each has one row that
 * outlives its sandbox and project; a job asks again until Boat accepts and
 * raises one alarm a day while any refusal is older than that.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";

import {
	acquireLock,
	db,
	isUndefinedTableError,
	releaseLock,
	renewLock,
	SandboxStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { BoatDeletionRefusals, BoatRuntime } from "./boat-runtime.js";

const PROVIDER = "boat";
const LOCK_KEY = "sandbox:refused-deletions";
const RETRY_AFTER_MS = 60 * 60 * 1000;
const RETRY_BATCH = 50;
const ALARM_AFTER_MS = 24 * 60 * 60 * 1000;
const ALARM_MAX_IDS = 20;

const refusals = tables.sandboxDeletionRefusal;

/** Runs `read`; before the table exists there is no refusal, so `none`. */
async function beforeMigration<T>(none: T, read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (isUndefinedTableError(error)) {
			return none;
		}
		throw error;
	}
}

export const deletionRefusals: BoatDeletionRefusals = {
	async record(handle, sandboxId) {
		const now = new Date();
		await db
			.insert(refusals)
			.values({
				provider: PROVIDER,
				handle,
				sandboxId,
				refusedAt: now,
				lastTriedAt: now,
			})
			.onConflictDoUpdate({
				target: [refusals.provider, refusals.handle],
				set: { lastTriedAt: now, resolvedAt: null, resolution: null },
			});
	},
	async resolve(handle, resolution) {
		const now = new Date();
		await beforeMigration(undefined, async () => {
			await db
				.update(refusals)
				.set({ lastTriedAt: now, resolvedAt: now, resolution })
				.where(
					and(
						eq(refusals.provider, PROVIDER),
						eq(refusals.handle, handle),
						isNull(refusals.resolvedAt),
					),
				);
		});
	},
	async openSince(sandboxId) {
		return await beforeMigration(undefined, async () => {
			const oldest = await db.query.sandboxDeletionRefusal.findFirst({
				where: {
					provider: PROVIDER,
					sandboxId,
					resolvedAt: { isNull: true },
				},
				orderBy: { refusedAt: "asc" },
				columns: { refusedAt: true },
			});
			return oldest?.refusedAt;
		});
	},
};

/** Which of these machines have an open refusal. */
export async function refusedHandles(handles: string[]): Promise<Set<string>> {
	return await beforeMigration(new Set<string>(), async () => {
		const rows = await db.query.sandboxDeletionRefusal.findMany({
			where: {
				provider: PROVIDER,
				handle: { in: handles },
				resolvedAt: { isNull: true },
			},
			columns: { handle: true },
		});
		return new Set(rows.map((row) => row.handle));
	});
}

/** Which of these machines a sandbox that is not destroyed still uses. */
async function handlesInUse(handles: string[]): Promise<Set<string | null>> {
	const rows = await db.query.sandbox.findMany({
		where: {
			containerId: { in: handles },
			status: { ne: SandboxStatus.DESTROYED },
		},
		columns: { containerId: true },
	});
	return new Set(rows.map((row) => row.containerId));
}

/** Asks Boat once more about each machine whose last try is an hour old. */
async function askAgain(
	boat: Pick<BoatRuntime, "requestDeletion">,
	isLockHeld: () => Promise<boolean>,
): Promise<number> {
	const due = await db.query.sandboxDeletionRefusal.findMany({
		where: {
			provider: PROVIDER,
			resolvedAt: { isNull: true },
			lastTriedAt: { lte: new Date(Date.now() - RETRY_AFTER_MS) },
		},
		orderBy: { lastTriedAt: "asc", refusedAt: "asc" },
		limit: RETRY_BATCH,
	});
	let settled = 0;
	for (const { id, handle, sandboxId } of due) {
		if (!(await isLockHeld())) {
			break;
		}
		const context = { sandboxId: handle, recordId: sandboxId };
		// Also for one that is left alone, or it would keep its place in the queue.
		const tried = async () => {
			await db
				.update(refusals)
				.set({ lastTriedAt: new Date() })
				.where(eq(refusals.id, id));
		};
		if ((await handlesInUse([handle])).has(handle)) {
			logger.warn(
				"Refused sandbox deletion not tried again: the machine is in use",
				context,
			);
			await tried();
			continue;
		}
		let answer: Awaited<ReturnType<BoatRuntime["requestDeletion"]>>;
		try {
			answer = await boat.requestDeletion(handle);
		} catch (error) {
			logger.warn("Could not ask again for a refused sandbox deletion", {
				...context,
				error: error instanceof Error ? error.message : String(error),
			});
			await tried();
			continue;
		}
		if (answer === "refused") {
			await tried();
			continue;
		}
		await deletionRefusals.resolve(handle, answer);
		settled++;
		logger.info("Refused sandbox deletion settled", {
			...context,
			resolution: answer,
		});
	}
	return settled;
}

/** One line for all refusals older than a day, at most once a day. */
async function raiseAlarm(): Promise<void> {
	const dayAgo = new Date(Date.now() - ALARM_AFTER_MS);
	const overdue = await db.query.sandboxDeletionRefusal.findMany({
		where: {
			provider: PROVIDER,
			resolvedAt: { isNull: true },
			refusedAt: { lte: dayAgo },
		},
		orderBy: { refusedAt: "asc" },
		columns: { id: true, handle: true, refusedAt: true },
	});
	if (overdue.length === 0) {
		return;
	}
	// Rows that are settled by now count too: the line was for all of them.
	const reported = await db.query.sandboxDeletionRefusal.findFirst({
		where: { provider: PROVIDER, reportedAt: { gt: dayAgo } },
		columns: { id: true },
	});
	if (reported) {
		return;
	}
	// People delete the listed machines, so never list one that is in use.
	const inUse = await handlesInUse(overdue.map((row) => row.handle));
	logger.error("Sandbox deletions refused for more than a day", {
		count: overdue.length,
		oldestRefusedAt: overdue[0].refusedAt.toISOString(),
		machineIds: overdue
			.map((row) => row.handle)
			.filter((handle) => !inUse.has(handle))
			.slice(0, ALARM_MAX_IDS),
	});
	// Only now: a line that comes twice is better than one that never comes.
	await db
		.update(refusals)
		.set({ reportedAt: new Date() })
		.where(
			inArray(
				refusals.id,
				overdue.map((row) => row.id),
			),
		);
}

/**
 * Sends only the delete, only for machines with an open refusal, with the key
 * the service runs with. Returns how many refusals are settled.
 */
export async function retryRefusedDeletions(
	boat: Pick<BoatRuntime, "requestDeletion">,
): Promise<number> {
	const owner = await acquireLock(LOCK_KEY);
	if (!owner) {
		return 0;
	}
	// One request can take half a minute, so the lock is renewed before each.
	const isLockHeld = async () => await renewLock(LOCK_KEY, owner);
	try {
		const settled = await askAgain(boat, isLockHeld);
		if (await isLockHeld()) {
			await raiseAlarm();
		}
		return settled;
	} catch (error) {
		if (!isUndefinedTableError(error)) {
			throw error;
		}
		logger.warn(
			"Refused sandbox deletions wait for the database migration; trying again later",
		);
		return 0;
	} finally {
		await releaseLock(LOCK_KEY, owner);
	}
}
