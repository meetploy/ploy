import { and, db, eq, isNull, ne, or, sql, tables } from "@meetploy/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function deleteSignInCodes(
	tx: Transaction,
	userId: string,
): Promise<void> {
	for (const table of [
		tables.oauthAuthorizationCode,
		tables.nativeOauthConsent,
		tables.nativeOauthCode,
		tables.deploymentAccessToken,
	]) {
		await tx.delete(table).where(eq(table.userId, userId));
	}
}

/**
 * Signs a user out everywhere once their password was reset: browser and CLI
 * sessions, native apps and protected deployments, as well as sign-ins,
 * account links and email changes still in progress.
 *
 * An address that was not verified yet starts over with the new password only:
 * its linked providers and passkeys are removed and can be added again.
 */
export async function endSessionsAfterPasswordReset(
	userId: string,
): Promise<void> {
	try {
		await cleanUp(userId);
	} catch (error) {
		if (!isDeadlock(error)) {
			throw error;
		}
		await cleanUp(userId);
	}
}

/** PostgreSQL ends one of two transactions that wait for each other. */
function isDeadlock(error: unknown): boolean {
	const cause = error instanceof Error && error.cause ? error.cause : error;
	return (cause as { code?: unknown } | null)?.code === "40P01";
}

async function cleanUp(userId: string): Promise<void> {
	await db.transaction(async (tx) => {
		// An exchange holds its code until its session is written. Taking the
		// codes first waits for it, and the lock on the user then holds back new
		// rows that belong to the user until the clean-up is done.
		await deleteSignInCodes(tx, userId);
		const [user] = await tx
			.select({ emailVerified: tables.user.emailVerified })
			.from(tables.user)
			.where(eq(tables.user.id, userId))
			.for("update");
		await deleteSignInCodes(tx, userId);
		await tx.delete(tables.session).where(eq(tables.session.userId, userId));
		await tx
			.update(tables.nativeOauthGrant)
			.set({ revokedAt: new Date() })
			.where(
				and(
					eq(tables.nativeOauthGrant.userId, userId),
					isNull(tables.nativeOauthGrant.revokedAt),
				),
			);
		// Email changes name the user in the identifier, everything else in the
		// value.
		await tx
			.delete(tables.verification)
			.where(
				or(
					eq(tables.verification.identifier, `email-change:${userId}`),
					sql`strpos(${tables.verification.value}, ${userId}) > 0`,
				),
			);

		if (user?.emailVerified) {
			return;
		}
		await tx
			.delete(tables.account)
			.where(
				and(
					eq(tables.account.userId, userId),
					ne(tables.account.providerId, "credential"),
				),
			);
		await tx.delete(tables.passkey).where(eq(tables.passkey.userId, userId));
	});
}
