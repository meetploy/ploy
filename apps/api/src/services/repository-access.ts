import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";

import {
	and,
	db,
	eq,
	getGitHubToken,
	OrganizationStatus,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import { isPloyGitEnabled } from "@meetploy/source";

import type { OrganizationRole } from "@meetploy/db";

export type Repository = typeof tables.repository.$inferSelect;

/** Throws 503 when Ploy Git is not configured on this installation. */
export function assertPloyGitEnabled(): void {
	if (!isPloyGitEnabled()) {
		throw new HTTPException(503, {
			message: "Ploy Git is not enabled on this installation",
		});
	}
}

/** The caller's role in an organization, or null when not a member. */
export async function getOrganizationRole(
	userId: string,
	organizationId: string,
): Promise<OrganizationRole | null> {
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		with: { organization: true },
	});
	if (
		!membership?.organization ||
		membership.organization.status === OrganizationStatus.DELETED
	) {
		return null;
	}
	return membership.role;
}

/**
 * Loads a repository the user may access. GitHub repositories belong to the
 * user who connected them; Ploy Git repositories belong to an organization
 * and are visible to its members. A numeric id is looked up as a GitHub id.
 */
export async function findAuthorizedRepository(
	userId: string,
	repositoryId: string,
): Promise<Repository | null> {
	const isGithubId = /^\d+$/.test(repositoryId);
	const repository = await db.query.repository.findFirst({
		where: isGithubId
			? { githubId: { eq: Number.parseInt(repositoryId, 10) } }
			: { id: { eq: repositoryId } },
	});
	if (!repository) {
		return null;
	}
	if (repository.provider === RepositoryProvider.PLOY) {
		if (!repository.organizationId) {
			return null;
		}
		const role = await getOrganizationRole(userId, repository.organizationId);
		return role ? repository : null;
	}
	return repository.userId === userId ? repository : null;
}

export async function getAuthorizedRepository(
	userId: string,
	repositoryId: string,
): Promise<Repository> {
	const repository = await findAuthorizedRepository(userId, repositoryId);
	if (!repository) {
		throw new HTTPException(404, { message: "Repository not found" });
	}
	return repository;
}

/** What a user's own GitHub connection may do with a repository. */
interface GitHubRepositoryAccess {
	push: boolean;
}

const requestOptions = () => ({ signal: AbortSignal.timeout(10_000) });

function gitHubError(error: unknown): HTTPException {
	const { status, response } = error as {
		status?: number;
		response?: { headers?: Record<string, string | undefined> };
	};
	const headers = response?.headers ?? {};
	if (status === 401) {
		return new HTTPException(401, { message: "GitHub account not connected" });
	}
	if (status === 404) {
		return new HTTPException(404, {
			message: "Repository not found in your GitHub account",
		});
	}
	const limited =
		status === 429 ||
		!!headers["retry-after"] ||
		headers["x-ratelimit-remaining"] === "0";
	if (status === 403 && !limited) {
		return new HTTPException(403, {
			message: headers["x-github-sso"]
				? "Your GitHub organization asks for single sign-on. Reconnect GitHub to authorize it."
				: "GitHub did not allow access to this repository",
		});
	}
	return new HTTPException(503, {
		message: limited
			? "GitHub is limiting requests right now. Try again in a few minutes."
			: "GitHub did not answer. Try again in a few minutes.",
	});
}

async function askGitHub<T>(
	userId: string,
	ask: (octokit: Octokit) => Promise<T>,
): Promise<T> {
	const token = await getGitHubToken(userId);
	if (!token) {
		throw new HTTPException(401, { message: "GitHub account not connected" });
	}
	try {
		return await ask(new Octokit({ auth: token }));
	} catch (error) {
		throw gitHubError(error);
	}
}

/**
 * Asks GitHub, with the user's own connection, what they may do with a stored
 * repository. Throws when they cannot read it or GitHub cannot be asked.
 */
export async function getGitHubRepositoryAccess(
	userId: string,
	githubId: number | null,
): Promise<GitHubRepositoryAccess> {
	return await askGitHub(userId, async (octokit) => {
		const { data } = await octokit.request(
			"GET /repositories/{repository_id}",
			{
				repository_id: githubId,
				request: requestOptions(),
			},
		);
		const { permissions } = data as { permissions?: { push?: boolean } };
		return { push: permissions?.push === true };
	});
}

/** The same for every repository the user is a member or collaborator of. */
export async function listGitHubRepositoryAccess(
	userId: string,
): Promise<Map<number, GitHubRepositoryAccess>> {
	return await askGitHub(userId, async (octokit) => {
		const access = new Map<number, GitHubRepositoryAccess>();
		for (let page = 1; ; page++) {
			const { data } = await octokit.request("GET /user/repos", {
				per_page: 100,
				page,
				request: requestOptions(),
			});
			for (const { id, permissions } of data) {
				access.set(id, { push: permissions?.push === true });
			}
			if (data.length < 100) {
				return access;
			}
		}
	});
}

/** Like `getGitHubRepositoryAccess`, or null when the user has no access. */
async function findGitHubRepositoryAccess(
	userId: string,
	githubId: number | null,
): Promise<GitHubRepositoryAccess | null> {
	try {
		return await getGitHubRepositoryAccess(userId, githubId);
	} catch (error) {
		if (error instanceof HTTPException && error.status !== 503) {
			return null;
		}
		throw error;
	}
}

/**
 * Whether a stored repository should act for another user from now on. Its
 * deployments and broker grants use the current user, who stays while GitHub
 * lets them push. A user who can only read it, as everyone can with a public
 * repository, makes room for one who can push.
 */
async function changesUser(
	repository: Repository,
	currentUserId: string,
	userId: string,
): Promise<boolean> {
	try {
		const current = await findGitHubRepositoryAccess(
			currentUserId,
			repository.githubId,
		);
		if (!current) {
			return true;
		}
		return (
			!current.push &&
			!!(await findGitHubRepositoryAccess(userId, repository.githubId))?.push
		);
	} catch (error) {
		// Nothing changes while GitHub cannot be asked.
		if (error instanceof HTTPException) {
			return false;
		}
		throw error;
	}
}

/** Gives a stored repository to `userId` if its current user lost access. */
export async function updateRepositoryUser(
	repository: Repository,
	userId: string,
): Promise<Repository> {
	const currentUserId = repository.userId;
	if (
		!currentUserId ||
		currentUserId === userId ||
		!(await changesUser(repository, currentUserId, userId))
	) {
		return repository;
	}
	const [updated] = await db
		.update(tables.repository)
		.set({ userId })
		.where(
			and(
				eq(tables.repository.id, repository.id),
				eq(tables.repository.userId, currentUserId),
			),
		)
		.returning();
	return updated ?? repository;
}
