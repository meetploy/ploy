import { and, eq } from "drizzle-orm";

import { logger } from "@ploy/logger";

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

		if (!accountRecord?.refreshToken) {
			logger.error("No GitHub refresh token found for user", { userId });
			return accountRecord?.accessToken || null;
		}

		const clientId = process.env.GITHUB_CLIENT_ID;
		const clientSecret = process.env.GITHUB_CLIENT_SECRET;

		if (!clientId || !clientSecret) {
			logger.error("GitHub OAuth credentials not configured");
			return accountRecord?.accessToken || null;
		}

		const response = await fetch(
			"https://github.com/login/oauth/access_token",
			{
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
			},
		);

		if (!response.ok) {
			logger.error("Failed to refresh GitHub token", {
				status: response.status,
				statusText: response.statusText,
			});
			return accountRecord?.accessToken || null;
		}

		const data = (await response.json()) as GitHubTokenResponse;

		if (!data.access_token) {
			logger.error("No access token in refresh response");
			return accountRecord?.accessToken || null;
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
				refreshToken: data.refresh_token || accountRecord.refreshToken,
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
