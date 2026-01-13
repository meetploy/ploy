import { and, db, eq, lt, tables } from "@meetploy/db";

const LOCK_TIMEOUT_MINUTES = 5;

export function hasErrorCode(error: unknown): error is { code: string } {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as { code: unknown }).code === "string"
	);
}

export async function acquireLock(key: string): Promise<boolean> {
	const lockExpiry = new Date(Date.now() - LOCK_TIMEOUT_MINUTES * 60 * 1000);

	try {
		await db.transaction(async (tx) => {
			await tx
				.delete(tables.lock)
				.where(
					and(eq(tables.lock.key, key), lt(tables.lock.updatedAt, lockExpiry)),
				);

			try {
				await tx.insert(tables.lock).values({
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
	await db.delete(tables.lock).where(eq(tables.lock.key, key));
}
