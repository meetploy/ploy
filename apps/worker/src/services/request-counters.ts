import {
	closeRequestCounters,
	discardRequestCounterBatch,
	getPendingRequestCounterBatches,
	readRequestCounterBatch,
} from "@meetploy/cache";
import { notInArray, sql, tables, withStatementTimeout } from "@meetploy/db";

// Short, so that a drain that is held up ends before the process has to.
const STATEMENT_TIMEOUT_MS = 3_000;
/** Lets others go on if Redis does not answer while the lock is held. */
const IDLE_TIMEOUT_MS = 3_000;
/** Rows per insert, well below Postgres' limit of 65535 parameters. */
const INSERT_CHUNK = 1000;

/**
 * Runs with no other drain at the same time. A batch is always read from Redis
 * inside, so a drain that was held up does not store what another one has
 * already stored, discarded and forgotten.
 */
async function withDrainLock<T>(
	run: Parameters<typeof withStatementTimeout<T>>[1],
): Promise<T> {
	return await withStatementTimeout(STATEMENT_TIMEOUT_MS, async (tx) => {
		await tx.execute(
			sql.raw(
				`set local idle_in_transaction_session_timeout = ${IDLE_TIMEOUT_MS}`,
			),
		);
		await tx.execute(sql`select pg_advisory_xact_lock(1819242088)`);
		return await run(tx);
	});
}

/** Stores a closed batch for billing, once, however often it is repeated. */
export async function storeRequestCounterBatch(batchId: string): Promise<void> {
	await withDrainLock(async (tx) => {
		const rows = await readRequestCounterBatch(batchId);
		if (rows.length === 0) {
			return;
		}
		const stored = await tx
			.insert(tables.requestCounterDrain)
			.values({ id: batchId })
			.onConflictDoNothing()
			.returning();
		if (stored.length === 0) {
			return;
		}
		for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
			await tx
				.insert(tables.requestCounterBatch)
				.values(rows.slice(start, start + INSERT_CHUNK));
		}
	});
}

/** Forgets the ids of batches that are gone from Redis and cannot come back. */
export async function forgetDiscardedBatches(): Promise<void> {
	await withDrainLock(async (tx) => {
		const pending = await getPendingRequestCounterBatches();
		await tx
			.delete(tables.requestCounterDrain)
			.where(notInArray(tables.requestCounterDrain.id, pending));
	});
}

/**
 * Moves the counted requests from Redis to the batches that are billed. It can
 * stop at any point and run any number of times at once: a batch stays in
 * Redis until it is stored, and its id stays in Postgres until it is gone from
 * Redis. Batches left when `signal` is aborted are stored by the next drain.
 */
export async function drainRequestCounters(
	signal?: AbortSignal,
): Promise<number> {
	const batchIds = await closeRequestCounters();
	for (const batchId of batchIds) {
		if (signal?.aborted) {
			return batchIds.length;
		}
		await storeRequestCounterBatch(batchId);
		await discardRequestCounterBatch(batchId);
	}
	if (batchIds.length > 0 && !signal?.aborted) {
		await forgetDiscardedBatches();
	}
	return batchIds.length;
}
