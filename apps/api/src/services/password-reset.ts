import { and, db, eq, isNull, ne, sql, tables } from "@meetploy/db";

/**
 * Signs a user out everywhere once their password was reset: browser and CLI
 * sessions, native apps, and sign-ins or account links still in progress.
 *
 * An address that was not verified yet starts over with the new password only:
 * its linked providers and passkeys are removed and can be added again.
 */
export async function endSessionsAfterPasswordReset(
	userId: string,
): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.delete(tables.session).where(eq(tables.session.userId, userId));
		await tx
			.delete(tables.oauthAuthorizationCode)
			.where(eq(tables.oauthAuthorizationCode.userId, userId));
		await tx
			.delete(tables.nativeOauthCode)
			.where(eq(tables.nativeOauthCode.userId, userId));
		await tx
			.update(tables.nativeOauthGrant)
			.set({ revokedAt: new Date() })
			.where(
				and(
					eq(tables.nativeOauthGrant.userId, userId),
					isNull(tables.nativeOauthGrant.revokedAt),
				),
			);
		await tx
			.delete(tables.verification)
			.where(sql`strpos(${tables.verification.value}, ${userId}) > 0`);

		const user = await tx.query.user.findFirst({
			where: { id: { eq: userId } },
			columns: { emailVerified: true },
		});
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
