import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

import { getSWRCache } from "@meetploy/cache";
import { and, db, eq, isNull, RepositoryStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isPloyRepository } from "@meetploy/shared";

type Repository = typeof tables.repository.$inferSelect;
type GitHubInstallation = typeof tables.githubInstallation.$inferSelect;

const STATUS_RECONCILIATION_FRESH_SECONDS = 5 * 60;

export interface GitHubInstallationPayload {
	id: number;
	account: {
		id: number;
		login: string;
	};
	app_id?: number | null;
	app_slug?: string | null;
	target_type?: string | null;
	permissions?: unknown;
	events?: string[] | null;
	suspended_at?: string | null;
}

function getRequestStatus(error: unknown): number | null {
	if (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		typeof error.status === "number"
	) {
		return error.status;
	}
	return null;
}

export async function findUserByGitHubAccount(
	githubAccountId: number,
): Promise<string | null> {
	try {
		const account = await db.query.account.findFirst({
			where: {
				providerId: {
					eq: "github",
				},
				accountId: {
					eq: githubAccountId.toString(),
				},
			},
		});

		return account?.userId || null;
	} catch (error) {
		logger.error(
			"Failed to find user by GitHub account",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

/** `userId` is who installed the app, or null when that is not known. */
export async function upsertGitHubInstallation(
	installation: GitHubInstallationPayload,
	userId: string | null,
): Promise<GitHubInstallation> {
	const installationMetadata = {
		githubInstallationId: installation.id,
		githubAccountId: String(installation.account.id),
		githubAccountLogin: installation.account.login,
		appId: installation.app_id ?? null,
		appSlug: installation.app_slug ?? null,
		targetType: installation.target_type ?? null,
		permissions: installation.permissions ?? {},
		events: installation.events ?? [],
		suspendedAt: installation.suspended_at
			? new Date(installation.suspended_at)
			: null,
		deleted: false,
	};

	const [installationRecord] = await db
		.insert(tables.githubInstallation)
		.values({ ...installationMetadata, userId })
		.onConflictDoUpdate({
			target: tables.githubInstallation.githubInstallationId,
			set: { ...installationMetadata, updatedAt: new Date() },
		})
		.returning();
	if (installationRecord.userId || !userId) {
		return installationRecord;
	}

	const [ownedInstallation] = await db
		.update(tables.githubInstallation)
		.set({ userId })
		.where(
			and(
				eq(tables.githubInstallation.id, installationRecord.id),
				isNull(tables.githubInstallation.userId),
			),
		)
		.returning();
	return ownedInstallation ?? installationRecord;
}

async function findRepositoryInstallation(
	owner: string,
	repo: string,
): Promise<GitHubInstallationPayload | null | undefined> {
	const appId = process.env.GITHUB_APP_ID;
	const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
	if (!appId || !privateKey) {
		logger.error("GitHub App credentials not configured");
		return undefined;
	}

	const octokit = new Octokit({
		authStrategy: createAppAuth,
		auth: {
			appId,
			privateKey: privateKey.replace(/\\n/g, "\n"),
		},
	});

	try {
		const { data } = await octokit.request(
			"GET /repos/{owner}/{repo}/installation",
			{ owner, repo },
		);

		if (!data.account || !("login" in data.account)) {
			logger.warn("GitHub App installation has no repository account", {
				owner,
				repo,
				githubInstallationId: data.id,
			});
			return undefined;
		}

		return {
			id: data.id,
			account: {
				id: data.account.id,
				login: data.account.login,
			},
			app_id: data.app_id,
			app_slug: data.app_slug,
			target_type: data.target_type,
			permissions: data.permissions,
			events: data.events,
			suspended_at: data.suspended_at,
		};
	} catch (error) {
		if (getRequestStatus(error) === 404) {
			return null;
		}
		throw error;
	}
}

export async function reconcileGitHubInstallation(
	repository: Repository,
): Promise<GitHubInstallation | null> {
	if (isPloyRepository(repository)) {
		return null;
	}
	const [owner, repo] = repository.fullName.split("/");
	if (!owner || !repo) {
		return null;
	}

	const remoteInstallation = await findRepositoryInstallation(owner, repo);
	if (remoteInstallation === undefined) {
		return null;
	}

	if (remoteInstallation === null) {
		if (repository.githubInstallationId) {
			await db
				.update(tables.repository)
				.set({
					githubInstallationId: null,
					status: RepositoryStatus.REMOVED,
				})
				.where(eq(tables.repository.id, repository.id));
		}
		return null;
	}

	const installation = await upsertGitHubInstallation(
		remoteInstallation,
		await findUserByGitHubAccount(remoteInstallation.account.id),
	);
	if (
		repository.githubInstallationId !== installation.id ||
		(repository.status === RepositoryStatus.REMOVED &&
			!installation.suspendedAt)
	) {
		await db
			.update(tables.repository)
			.set({
				githubInstallationId: installation.id,
				...(!installation.suspendedAt
					? { status: RepositoryStatus.ACTIVE }
					: {}),
			})
			.where(eq(tables.repository.id, repository.id));

		logger.info("Reconciled GitHub App installation for repository", {
			repositoryId: repository.id,
			installationId: installation.id,
		});
	}

	return installation;
}

async function findLocalInstallation(
	installationId: string,
): Promise<GitHubInstallation | null> {
	return (
		(await db.query.githubInstallation.findFirst({
			where: {
				id: { eq: installationId },
			},
		})) ?? null
	);
}

export async function getGitHubInstallationForStatus(
	repository: Repository,
): Promise<GitHubInstallation | null> {
	if (repository.githubInstallationId) {
		const localInstallation = await findLocalInstallation(
			repository.githubInstallationId,
		);
		if (localInstallation) {
			return localInstallation;
		}
	}

	try {
		const installationId = await getSWRCache<string | null>(
			`github-installation-status:${repository.id}`,
			async () => {
				try {
					return (await reconcileGitHubInstallation(repository))?.id ?? null;
				} catch (error) {
					logger.warn(
						"Failed to reconcile GitHub App installation during status read",
						{
							repositoryId: repository.id,
							error,
						},
					);
					return null;
				}
			},
			{
				freshSeconds: STATUS_RECONCILIATION_FRESH_SECONDS,
				staleSeconds: 0,
			},
		);

		return installationId ? await findLocalInstallation(installationId) : null;
	} catch (error) {
		logger.warn(
			"Failed to reconcile GitHub App installation during status read",
			{
				repositoryId: repository.id,
				error,
			},
		);
		return null;
	}
}
