import { and, db, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

/**
 * Get GitHub access token for a user
 * Checks if the token is expired and logs warnings if needed
 *
 * Note: GitHub OAuth tokens typically don't expire unless revoked.
 * If a token is expired or returns 401, the user needs to re-authorize.
 */
export async function getGitHubToken(userId: string): Promise<string | null> {
	try {
		const [account] = await db
			.select()
			.from(tables.account)
			.where(
				and(
					eq(tables.account.userId, userId),
					eq(tables.account.providerId, "github"),
				),
			)
			.limit(1);

		if (!account?.accessToken) {
			logger.error("No GitHub token found for user", { userId });
			return null;
		}

		// Check if token is expired (if expiration is set)
		if (account.accessTokenExpiresAt) {
			const now = new Date();
			const expiresAt = new Date(account.accessTokenExpiresAt);

			if (now >= expiresAt) {
				logger.warn("GitHub access token has expired", {
					userId,
					expiresAt,
				});

				// If we have a refresh token, we could try to refresh
				// But better-auth 1.2.7 doesn't have built-in support for this
				// The user will need to re-authorize
				if (account.refreshToken) {
					logger.info(
						"Refresh token available but automatic refresh not implemented",
						{
							userId,
						},
					);
				}

				return null;
			}
		}

		return account.accessToken;
	} catch (error) {
		logger.error(
			"Failed to get GitHub token",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}
