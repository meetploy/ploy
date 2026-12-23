import { sign } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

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
	error?: string;
}

export type GitHubConnectionStatus =
	| "connected"
	| "not_connected"
	| "reconnect_required";

export interface GitHubTokenResult {
	token: string | null;
	status: GitHubConnectionStatus;
}

const REFRESH_SETTLE_ATTEMPTS = 10;
const REFRESH_SETTLE_DELAY_MS = 300;

type AccountRecord = typeof account.$inferSelect;

/** In-flight refreshes per user, so concurrent callers share one refresh. */
const refreshes = new Map<string, Promise<GitHubTokenResult>>();

async function loadGitHubAccount(
	userId: string,
): Promise<AccountRecord | undefined> {
	const [accountRecord] = await db
		.select()
		.from(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, "github")))
		.limit(1);
	return accountRecord;
}

/** The stored access token, unless it expires within 5 minutes. */
function usableToken(record: AccountRecord): string | null {
	if (!record.accessToken) {
		return null;
	}
	const bufferMs = 5 * 60 * 1000;
	const isExpired =
		record.accessTokenExpiresAt &&
		record.accessTokenExpiresAt.getTime() - bufferMs < Date.now();
	return isExpired ? null : record.accessToken;
}

/**
 * GitHub refresh tokens are single-use. When another API replica refreshed
 * with the same token first, GitHub rejects ours; wait for that replica to
 * store its result instead of reporting the account as disconnected.
 */
async function awaitConcurrentRefresh(
	userId: string,
	usedRefreshToken: string,
): Promise<string | null> {
	for (let attempt = 0; attempt < REFRESH_SETTLE_ATTEMPTS; attempt++) {
		const record = await loadGitHubAccount(userId);
		if (record && record.refreshToken !== usedRefreshToken) {
			const token = usableToken(record);
			if (token) {
				logger.info("Using GitHub token refreshed concurrently", { userId });
				return token;
			}
		}
		await sleep(REFRESH_SETTLE_DELAY_MS);
	}
	return null;
}

/**
 * Resolves a usable GitHub access token for the user, refreshing it when
 * needed. Never falls back to a token we know GitHub will reject: callers get
 * `null` plus a status they can turn into a "reconnect your GitHub account"
 * prompt instead of an opaque 401 further down the line.
 */
export async function resolveGitHubToken(
	userId: string,
): Promise<GitHubTokenResult> {
	const accountRecord = await loadGitHubAccount(userId);

	if (!accountRecord?.accessToken) {
		logger.error("No GitHub account found for user", { userId });
		return { token: null, status: "not_connected" };
	}

	const token = usableToken(accountRecord);
	if (token) {
		return { token, status: "connected" };
	}

	// Token is expired or about to expire, try to refresh
	if (!accountRecord.refreshToken) {
		logger.warn("GitHub token expired and no refresh token available", {
			userId,
		});
		return { token: null, status: "reconnect_required" };
	}

	const pending = refreshes.get(userId);
	if (pending) {
		return await pending;
	}
	const refresh = refreshGitHubToken(
		userId,
		accountRecord.id,
		accountRecord.refreshToken,
	).finally(() => {
		refreshes.delete(userId);
	});
	refreshes.set(userId, refresh);
	return await refresh;
}

async function refreshGitHubToken(
	userId: string,
	accountId: string,
	refreshToken: string,
): Promise<GitHubTokenResult> {
	const clientId = process.env.GITHUB_CLIENT_ID;
	const clientSecret = process.env.GITHUB_CLIENT_SECRET;

	if (!clientId || !clientSecret) {
		logger.error("GitHub OAuth credentials not configured, cannot refresh", {
			userId,
		});
		return { token: null, status: "reconnect_required" };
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
				refresh_token: refreshToken,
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
		return { token: null, status: "reconnect_required" };
	}
	clearTimeout(timeout);

	if (!response.ok) {
		const responseText = await response.text();
		const concurrent = await awaitConcurrentRefresh(userId, refreshToken);
		if (concurrent) {
			return { token: concurrent, status: "connected" };
		}
		logger.error("Failed to refresh GitHub token", {
			userId,
			status: response.status,
			statusText: response.statusText,
			response: responseText,
		});
		return { token: null, status: "reconnect_required" };
	}

	const data = (await response.json()) as GitHubTokenResponse;

	if (!data.access_token) {
		const concurrent = await awaitConcurrentRefresh(userId, refreshToken);
		if (concurrent) {
			return { token: concurrent, status: "connected" };
		}
		logger.error("No access token in refresh response", {
			userId,
			error: data.error,
		});
		return { token: null, status: "reconnect_required" };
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
			refreshToken: data.refresh_token ?? refreshToken,
			accessTokenExpiresAt: expiresAt,
			refreshTokenExpiresAt,
			scope: data.scope,
		})
		.where(eq(account.id, accountId));

	logger.info("GitHub token refreshed successfully", { userId });

	return { token: data.access_token, status: "connected" };
}

export async function getGitHubToken(userId: string): Promise<string | null> {
	const { token } = await resolveGitHubToken(userId);
	return token;
}

/**
 * Reports whether the user's GitHub connection still works. Tokens can be
 * revoked upstream (uninstalling the GitHub App, revoking the authorization)
 * while looking perfectly valid in our database, so a locally usable token is
 * verified against GitHub before we call the connection healthy.
 */
export async function getGitHubConnectionStatus(
	userId: string,
): Promise<GitHubConnectionStatus> {
	const { token, status } = await resolveGitHubToken(userId);

	if (!token) {
		return status;
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => {
		controller.abort();
	}, 10000);

	try {
		const response = await fetch("https://api.github.com/user", {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
			},
			signal: controller.signal,
		});

		if (response.status === 401) {
			logger.warn("GitHub rejected the stored access token", { userId });
			return "reconnect_required";
		}

		return "connected";
	} catch (error) {
		// A network blip is not proof the connection is broken; don't cry wolf.
		logger.warn("Could not verify GitHub token, assuming it is valid", {
			userId,
			error: error instanceof Error ? error.message : String(error),
		});
		return "connected";
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Mint a GitHub App installation token for a repository. With `readOnly` the
 * token is narrowed to that single repository with read-only contents access —
 * what a build needs to clone, and nothing a build script could abuse to push
 * or reach the installation's other repositories. With `permissions` it is
 * narrowed to that repository and exactly those permissions.
 */
export async function getGitHubAppInstallationToken(
	repositoryId: string,
	options: {
		readOnly?: boolean;
		permissions?: Record<string, "read" | "write">;
	} = {},
): Promise<string | null> {
	const repository = await db.query.repository.findFirst({
		where: {
			id: {
				eq: repositoryId,
			},
		},
	});

	if (!repository?.githubInstallationId || repository.githubId === null) {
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

	return await getGitHubAppInstallationTokenForInstallation(
		installation.githubInstallationId,
		options.readOnly
			? {
					repositoryIds: [repository.githubId],
					permissions: { contents: "read", metadata: "read" },
				}
			: options.permissions
				? {
						repositoryIds: [repository.githubId],
						permissions: { metadata: "read", ...options.permissions },
					}
				: undefined,
	);
}

export async function getGitHubAppInstallationTokenForInstallation(
	githubInstallationId: number,
	scope?: {
		repositoryIds: number[];
		permissions: Record<string, "read" | "write">;
	},
): Promise<string | null> {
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
		installationId: githubInstallationId,
		...scope,
	});

	return token;
}
/** A GitHub App other than the platform's own, configured for one project. */
export interface GitHubAppCredentials {
	appId: string;
	privateKey: string;
}
export interface GitHubAppInstallationCredential {
	token: string;
	expiresAt: string;
	/** GitHub's raw answer, returned for a project's own App so its scope can be checked. */
	scope?: object;
}
export async function getGitHubAppInstallationCredential(
	githubInstallationId: number,
	scope: {
		repositoryIds: [number];
		permissions: Record<string, "read" | "write">;
	},
	mintDeadline?: number,
	app?: GitHubAppCredentials,
): Promise<GitHubAppInstallationCredential | null> {
	const appId = app?.appId ?? process.env.GITHUB_APP_ID;
	const privateKey = app?.privateKey ?? process.env.GITHUB_APP_PRIVATE_KEY;
	if (!appId || !privateKey) {
		return null;
	}
	if (
		!Number.isSafeInteger(githubInstallationId) ||
		githubInstallationId <= 0 ||
		scope.repositoryIds.length !== 1 ||
		!Number.isSafeInteger(scope.repositoryIds[0]) ||
		scope.repositoryIds[0] <= 0 ||
		!Object.keys(scope.permissions).length
	) {
		throw new Error(
			"Exactly one selected repository and explicit permissions are required",
		);
	}
	const auth = createAppAuth({
		appId,
		createJwt: async () =>
			createBoundedGitHubAppJwt(
				appId,
				privateKey,
				mintDeadline ?? Date.now() + 120000,
			),
	});
	let appToken: { token: string };
	try {
		appToken = await auth({ type: "app" });
	} catch {
		throw new GitHubInstallationCredentialNotIssued(
			"GitHub mint admission expired or signing unavailable",
		);
	}
	const response = await fetch(
		`https://api.github.com/app/installations/${githubInstallationId}/access_tokens`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${appToken.token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				repository_ids: scope.repositoryIds,
				permissions: scope.permissions,
			}),
			redirect: "error",
			signal: AbortSignal.timeout(10000),
		},
	);
	if (!response.ok) {
		// GitHub answered: an uninstalled, suspended or narrowed installation of a
		// project's own App issued nothing, so there is no token to clean up.
		if (app && [401, 403, 404, 422].includes(response.status)) {
			throw new GitHubInstallationCredentialNotIssued(
				"GitHub refused the installation credential",
				response.status,
			);
		}
		throw new Error("GitHub installation credential request failed");
	}
	const result: unknown = await response.json();
	if (
		!result ||
		typeof result !== "object" ||
		!("token" in result) ||
		!("expires_at" in result) ||
		typeof result.token !== "string" ||
		typeof result.expires_at !== "string"
	) {
		throw new Error("Invalid GitHub installation credential response");
	}
	return {
		token: result.token,
		expiresAt: result.expires_at,
		...(app ? { scope: result } : {}),
	};
}

export function createBoundedGitHubAppJwt(
	appId: string,
	privateKey: string,
	mintDeadline: number,
) {
	if (
		!Number.isFinite(mintDeadline) ||
		Date.now() >= mintDeadline ||
		mintDeadline > Date.now() + 600000
	) {
		throw new GitHubInstallationCredentialNotIssued(
			"GitHub mint admission expired",
		);
	}
	const header = Buffer.from(
		JSON.stringify({ alg: "RS256", typ: "JWT" }),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			iat: Math.floor(Date.now() / 1000) - 60,
			exp: Math.floor(mintDeadline / 1000),
			iss: appId,
		}),
	).toString("base64url");
	const value = `${header}.${payload}`;
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(value),
		privateKey.replace(/\\n/g, "\n"),
	).toString("base64url");
	return {
		jwt: `${value}.${signature}`,
		expiresAt: new Date(Math.floor(mintDeadline / 1000) * 1000).toISOString(),
	};
}
export class GitHubInstallationCredentialNotIssued extends Error {
	public override name = "GitHubInstallationCredentialNotIssued";
	public constructor(
		message: string,
		public readonly status?: number,
	) {
		super(message);
	}
}
