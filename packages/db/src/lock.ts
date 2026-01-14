import { and, eq, lt } from "drizzle-orm";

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

export async function acquireLock(
	key: string,
	timeoutMinutes: number = DEFAULT_LOCK_TIMEOUT_MINUTES,
): Promise<boolean> {
	const lockExpiry = new Date(Date.now() - timeoutMinutes * 60 * 1000);

	try {
		await db.transaction(async (tx) => {
			await tx
				.delete(lock)
				.where(and(eq(lock.key, key), lt(lock.updatedAt, lockExpiry)));

			try {
				await tx.insert(lock).values({
					key,
				});
			} catch (insertError) {
				const actualError =
					(insertError as { cause?: unknown })?.cause || insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});

		return true;
	} catch (error) {
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return false;
		}
		throw error;
	}
}

export async function releaseLock(key: string): Promise<void> {
	await db.delete(lock).where(eq(lock.key, key));
}
