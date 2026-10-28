import { createDeploySkipChecker } from "@/services/deploy-skip.js";
import { createPendingDeployment } from "@/services/deployment.js";
import { reconcilePendingProjects } from "@/services/pending-projects.js";

import {
	db,
	eq,
	ProjectStatus,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	branchFromRef,
	getPloyGitBackend,
	getSourceProvider,
	ZERO_SHA,
} from "@meetploy/source";

type Repository = typeof tables.repository.$inferSelect;

export interface PloyPush {
	ref: string;
	before: string;
	after: string;
}

export type PloyPushOutcome =
	| { handled: true; deploymentIds: string[] }
	| { handled: false; reason: string };

export async function findPloyRepositoryByStorageId(
	candidates: string[],
): Promise<Repository | undefined> {
	if (candidates.length === 0) {
		return undefined;
	}
	return await db.query.repository.findFirst({
		where: {
			provider: { eq: RepositoryProvider.PLOY },
			storageRepoId: { in: candidates },
		},
	});
}

/**
 * Creates a pending deployment for every active project on a Ploy Git
 * repository after a branch push, and rescans the production branch for new
 * ploy.yaml files. Tags, deletions and pushes during an import are ignored.
 */
export async function handlePloyPush(
	repository: Repository,
	push: PloyPush,
): Promise<PloyPushOutcome> {
	const branch = branchFromRef(push.ref);
	if (!branch) {
		return { handled: false, reason: "not a branch" };
	}
	if (push.after === ZERO_SHA) {
		return { handled: false, reason: "branch deleted" };
	}
	if (!repository.syncEnabled) {
		return { handled: false, reason: "repository import in progress" };
	}

	const commitMessage = repository.storageRepoId
		? await getPloyGitBackend()
				.getCommit(repository.storageRepoId, push.after)
				.then((commit) => commit?.message ?? null)
				.catch(() => null)
		: null;

	await db
		.update(tables.repository)
		.set({ pushedAt: new Date() })
		.where(eq(tables.repository.id, repository.id));

	const projects = await db.query.project.findMany({
		where: {
			repositoryId: { eq: repository.id },
			status: { eq: ProjectStatus.ACTIVE },
		},
	});

	const reader = getSourceProvider(repository).getFileReader();
	const getSkipReason = createDeploySkipChecker({
		branch,
		commitSha: push.after,
		commitMessage,
		defaultBranch: repository.defaultBranch,
		reader,
	});

	const deploymentIds: string[] = [];
	for (const project of projects) {
		try {
			const skipReason = await getSkipReason(project);
			if (skipReason) {
				logger.info("Skipping deployment for Ploy Git push", {
					repositoryId: repository.id,
					projectId: project.id,
					commitSha: push.after,
					branch,
					reason: skipReason,
				});
				continue;
			}
			deploymentIds.push(
				await createPendingDeployment(
					project.id,
					push.after,
					branch,
					project.deploymentUrl,
					commitMessage,
				),
			);
		} catch (error) {
			logger.error(
				`Failed to create deployment for project ${project.id} after push`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	logger.info("Processed Ploy Git push", {
		repositoryId: repository.id,
		branch,
		commitSha: push.after,
		deployments: deploymentIds.length,
	});

	if (branch === repository.defaultBranch) {
		await reconcilePendingProjects(repository, reader, push.after);
	}

	return { handled: true, deploymentIds };
}
