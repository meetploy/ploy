import { createPendingDeployment } from "@/services/deployment.js";

import {
	db,
	DeploymentStatus,
	eq,
	SourceMigrationKind,
	SourceMigrationStatus,
	StorageSyncStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getSourceProvider } from "@meetploy/source";

type Repository = typeof tables.repository.$inferSelect;

export const ACTIVE_MIGRATION_STATUSES = [
	SourceMigrationStatus.PENDING,
	SourceMigrationStatus.RUNNING,
];

export const IN_PROGRESS_DEPLOYMENT_STATUSES = [
	DeploymentStatus.PENDING,
	DeploymentStatus.SYNCING,
	DeploymentStatus.BUILDING,
	DeploymentStatus.UPLOADING,
];

export async function findActiveMigration(projectId: string) {
	return await db.query.sourceMigration.findFirst({
		where: {
			projectId: { eq: projectId },
			status: { in: ACTIVE_MIGRATION_STATUSES },
		},
		orderBy: (migration, { desc }) => [desc(migration.createdAt)],
	});
}

/** Deploys the repository head when a project has never been deployed. */
export async function ensureInitialDeployment(
	projectId: string,
	repository: Repository,
): Promise<void> {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
	});
	if (!project) {
		return;
	}
	const existing = await db.query.deployment.findFirst({
		where: { projectId: { eq: projectId } },
	});
	if (existing) {
		return;
	}
	const head = await getSourceProvider(repository)
		.getHeadCommit(repository.defaultBranch)
		.catch(() => null);
	if (!head) {
		return;
	}
	await createPendingDeployment(
		project.id,
		head.sha,
		repository.defaultBranch,
		project.deploymentUrl,
		head.message,
	);
}

/**
 * Finishes an "enable GitHub sync" move once the mirror reports its first
 * sync: the project switches to the Ploy Git repository on success and stays
 * on GitHub on failure.
 */
export async function completeGitHubSyncMigration(
	repository: Repository,
	status: StorageSyncStatus,
	errorMessage: string | null,
): Promise<void> {
	if (
		status !== StorageSyncStatus.SYNCED &&
		status !== StorageSyncStatus.FAILED
	) {
		return;
	}
	const migration = await db.query.sourceMigration.findFirst({
		where: {
			toRepositoryId: { eq: repository.id },
			kind: { eq: SourceMigrationKind.ENABLE_GITHUB_SYNC },
			status: { eq: SourceMigrationStatus.RUNNING },
		},
	});
	if (!migration) {
		return;
	}

	if (status === StorageSyncStatus.FAILED) {
		await db
			.update(tables.sourceMigration)
			.set({
				status: SourceMigrationStatus.FAILURE,
				errorMessage: errorMessage ?? "GitHub sync failed",
				completedAt: new Date(),
			})
			.where(eq(tables.sourceMigration.id, migration.id));
		return;
	}

	await db.transaction(async (tx) => {
		await tx
			.update(tables.project)
			.set({ repositoryId: repository.id })
			.where(eq(tables.project.id, migration.projectId));
		await tx
			.update(tables.sourceMigration)
			.set({
				status: SourceMigrationStatus.SUCCESS,
				completedAt: new Date(),
			})
			.where(eq(tables.sourceMigration.id, migration.id));
	});
	logger.info("Project now mirrors GitHub through Ploy Git", {
		projectId: migration.projectId,
		repositoryId: repository.id,
	});
	await ensureInitialDeployment(migration.projectId, repository);
}
