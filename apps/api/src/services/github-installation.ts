import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

import { db, eq, RepositoryStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

type Repository = typeof tables.repository.$inferSelect;
type GitHubInstallation = typeof tables.githubInstallation.$inferSelect;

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

export async function upsertGitHubInstallation(
	installation: GitHubInstallationPayload,
	userId: string,
): Promise<GitHubInstallation> {
	const existing = await db.query.githubInstallation.findFirst({
		where: {
			githubInstallationId: { eq: installation.id },
		},
	});
	const installationRecord = {
		githubInstallationId: installation.id,
		userId: existing?.userId ?? userId,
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

	if (existing) {
		await db
			.update(tables.githubInstallation)
			.set(installationRecord)
			.where(eq(tables.githubInstallation.id, existing.id));
		return { ...existing, ...installationRecord };
	}

	const [created] = await db
		.insert(tables.githubInstallation)
		.values(installationRecord)
		.returning();
	return created;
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
		repository.userId,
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
