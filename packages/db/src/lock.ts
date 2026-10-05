import { randomUUID } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";

import { db } from "./db.js";
import { lock } from "./schema.js";

const DEFAULT_LOCK_TIMEOUT_MINUTES = 5;

export function hasErrorCode(error: unknown): error is { code: string } {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as { code: unknown }).code === "string"
	);
}

/**
 * Try to take a named lock, returning a fencing token on success and null when
 * someone else holds it.
 *
 * The token is what makes release safe. Without one, a holder that overran the
 * expiry would delete whatever row it found on the way out — including the row
 * belonging to the instance that had since taken over — leaving the lock free
 * while two instances believed they held it.
 */
export async function acquireLock(
	key: string,
	timeoutMinutes: number = DEFAULT_LOCK_TIMEOUT_MINUTES,
): Promise<string | null> {
	const lockExpiry = new Date(Date.now() - timeoutMinutes * 60 * 1000);
	const owner = randomUUID();

	try {
		await db.transaction(async (tx) => {
			await tx
				.delete(lock)
				.where(and(eq(lock.key, key), lt(lock.updatedAt, lockExpiry)));

			try {
				await tx.insert(lock).values({ key, owner });
			} catch (insertError) {
				const actualError =
					(insertError as { cause?: unknown }).cause ?? insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});

		return owner;
	} catch (error) {
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return null;
		}
		throw error;
	}
}

/**
 * Refresh the lock's expiry.
 *
 * `updatedAt` is only touched here. Drizzle's `$onUpdate` never fired for these
 * rows because nothing ever updated them, so a lock expired exactly
 * `timeoutMinutes` after acquisition no matter how healthy the holder was.
 * Returns false once the lock has been lost, which is the caller's signal to
 * stop.
 */
export async function renewLock(key: string, owner: string): Promise<boolean> {
	const result = await db
		.update(lock)
		.set({ updatedAt: sql`now()` })
		.where(and(eq(lock.key, key), eq(lock.owner, owner)))
		.returning({ id: lock.id });

	return result.length > 0;
}

/** Release a lock, but only if this owner still holds it. */
export async function releaseLock(key: string, owner: string): Promise<void> {
	await db.delete(lock).where(and(eq(lock.key, key), eq(lock.owner, owner)));
}

/**
 * Release a lock regardless of who holds it.
 *
 * Only for supervisory cleanup — reaping locks left behind by a worker that
 * died or a deployment that timed out — where by definition there is no owner
 * token to present. Ordinary release paths must use `releaseLock`.
 */
export async function forceReleaseLock(key: string): Promise<void> {
	await db.delete(lock).where(eq(lock.key, key));
}
