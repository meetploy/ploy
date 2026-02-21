import { createAppAuth } from "@octokit/auth-app";
import { and, eq } from "drizzle-orm";

import { logger } from "@meetploy/logger";

import { db } from "./db.js";
import { account } from "./schema.js";

interface GitHubTokenResponse {
	access_token: string;
	token_type: string;
	scope: string;
	refresh_token?: string;
	expires_in?: number;
	refresh_token_expires_in?: number;
}

export async function getGitHubToken(userId: string): Promise<string | null> {
	try {
		const [accountRecord] = await db
			.select()
			.from(account)
			.where(and(eq(account.userId, userId), eq(account.providerId, "github")))
			.limit(1);

		if (!accountRecord.accessToken) {
			logger.error("No GitHub account found for user", { userId });
			return null;
		}

		// Check if token is still valid (with 5 minute buffer)
		const now = new Date();
		const bufferMs = 5 * 60 * 1000; // 5 minutes
		const isExpired =
			accountRecord.accessTokenExpiresAt &&
			accountRecord.accessTokenExpiresAt.getTime() - bufferMs < now.getTime();

		// If token is not expired, return it
		if (!isExpired && accountRecord.accessToken) {
			return accountRecord.accessToken;
		}

		// Token is expired or about to expire, try to refresh
		if (!accountRecord.refreshToken) {
			logger.warn("GitHub token expired and no refresh token available", {
				userId,
			});
			// Return the token anyway, GitHub might still accept it
			return accountRecord.accessToken;
		}

		const clientId = process.env.GITHUB_CLIENT_ID;
		const clientSecret = process.env.GITHUB_CLIENT_SECRET;

		if (!clientId || !clientSecret) {
			logger.warn(
				"GitHub OAuth credentials not configured, using existing token",
				{
					userId,
				},
			);
			return accountRecord.accessToken;
		}

		logger.info("Refreshing expired GitHub token", { userId });

		// Add timeout to prevent hanging on GitHub API
		const controller = new AbortController();
		const timeout = setTimeout(() => {
			controller.abort();
		}, 30000); // 30 second timeout

		let response: Response;
		try {
			response = await fetch("https://github.com/login/oauth/access_token", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify({
					client_id: clientId,
					client_secret: clientSecret,
					grant_type: "refresh_token",
					refresh_token: accountRecord.refreshToken,
				}),
				signal: controller.signal,
			});
		} catch (fetchError) {
			clearTimeout(timeout);
			if (fetchError instanceof Error && fetchError.name === "AbortError") {
				logger.error("GitHub token refresh timed out", { userId });
			} else {
				logger.error(
					"GitHub token refresh fetch failed",
					fetchError instanceof Error
						? fetchError
						: new Error(String(fetchError)),
				);
			}
			// Return old token as fallback
			return accountRecord.accessToken;
		}
		clearTimeout(timeout);

		if (!response.ok) {
			const responseText = await response.text();
			logger.error("Failed to refresh GitHub token", {
				userId,
				status: response.status,
				statusText: response.statusText,
				response: responseText,
			});
			// Return old token as fallback
			return accountRecord.accessToken;
		}

		const data = (await response.json()) as GitHubTokenResponse;

		if (!data.access_token) {
			logger.error("No access token in refresh response", { userId });
			return accountRecord.accessToken;
		}

		const expiresAt = data.expires_in
			? new Date(Date.now() + data.expires_in * 1000)
			: null;

		const refreshTokenExpiresAt = data.refresh_token_expires_in
			? new Date(Date.now() + data.refresh_token_expires_in * 1000)
			: null;

		await db
			.update(account)
			.set({
				accessToken: data.access_token,
				refreshToken: data.refresh_token ?? accountRecord.refreshToken,
				accessTokenExpiresAt: expiresAt,
				refreshTokenExpiresAt,
				scope: data.scope,
			})
			.where(eq(account.id, accountRecord.id));

		logger.info("GitHub token refreshed successfully", { userId });

		return data.access_token;
	} catch (error) {
		logger.error(
			"Failed to get GitHub token",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

export async function getGitHubAppInstallationToken(
	repositoryId: string,
): Promise<string | null> {
	try {
		const repository = await db.query.repository.findFirst({
			where: {
				id: {
					eq: repositoryId,
				},
			},
		});

		if (!repository?.githubInstallationId) {
			logger.error("No GitHub installation found for repository", {
				repositoryId,
			});
			return null;
		}

		const installation = await db.query.githubInstallation.findFirst({
			where: {
				id: {
					eq: repository.githubInstallationId,
				},
				deleted: false,
			},
		});

		if (!installation) {
			logger.error("GitHub installation not found", {
				installationId: repository.githubInstallationId,
			});
			return null;
		}

		const appId = process.env.GITHUB_APP_ID;
		const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;

		if (!appId || !privateKey) {
			logger.error("GitHub App credentials not configured");
			return null;
		}

		const auth = createAppAuth({
			appId,
			privateKey: privateKey.replace(/\\n/g, "\n"),
		});

		const { token } = await auth({
			type: "installation",
			installationId: installation.githubInstallationId,
		});

		return token;
	} catch (error) {
		logger.error(
			"Failed to get GitHub App installation token",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}
