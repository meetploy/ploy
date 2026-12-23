import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";

import {
	db,
	getGitHubToken,
	OrganizationStatus,
	RepositoryProvider,
} from "@meetploy/db";
import { isPloyGitEnabled } from "@meetploy/source";

import type { OrganizationRole, tables } from "@meetploy/db";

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

/**
 * Asks GitHub, with the user's own connection, whether they can read a stored
 * repository. The stored row alone does not follow changes on GitHub.
 */
export async function assertGitHubRepositoryReadable(
	userId: string,
	repository: Pick<Repository, "githubId">,
): Promise<void> {
	const token = await getGitHubToken(userId);
	if (!token) {
		throw new HTTPException(401, { message: "GitHub account not connected" });
	}
	try {
		await new Octokit({ auth: token }).request(
			"GET /repositories/{repository_id}",
			{ repository_id: repository.githubId },
		);
	} catch (error) {
		const status =
			error && typeof error === "object" && "status" in error
				? error.status
				: undefined;
		if (status === 401) {
			throw new HTTPException(401, { message: "GitHub account not connected" });
		}
		if (status === 403 || status === 404) {
			throw new HTTPException(404, {
				message: "Repository not found in your GitHub account",
			});
		}
		throw error;
	}
}
