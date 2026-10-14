import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	OrganizationStatus,
	ProjectStatus,
	SandboxStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getS3Config } from "@meetploy/shared";

import { IN_PROGRESS_STATUSES } from "./deployment-processor.js";
import { runningDeployments } from "./lock-manager.js";
import { getS3Client } from "./upload.js";

async function deleteProjectStorage(projectId: string): Promise<void> {
	const { bucket, accessKeyId, secretAccessKey } = getS3Config();
	if (!bucket || !accessKeyId || !secretAccessKey) {
		logger.warn("S3 not configured, skipping storage cleanup for project", {
			projectId,
		});
		return;
	}

	const s3Client = getS3Client();
	const prefix = `sites/${projectId}/`;

	let continuationToken: string | undefined;
	let deletedCount = 0;

	do {
		const listResponse = await s3Client.send(
			new ListObjectsV2Command({
				Bucket: bucket,
				Prefix: prefix,
				ContinuationToken: continuationToken,
			}),
		);

		const objects = (listResponse.Contents ?? [])
			.map((object) => object.Key)
			.filter((key): key is string => !!key)
			.map((key) => ({ Key: key }));

		if (objects.length > 0) {
			await s3Client.send(
				new DeleteObjectsCommand({
					Bucket: bucket,
					Delete: { Objects: objects },
				}),
			);
			deletedCount += objects.length;
		}

		continuationToken = listResponse.IsTruncated
			? listResponse.NextContinuationToken
			: undefined;
	} while (continuationToken);

	if (deletedCount > 0) {
		logger.info("Deleted project deployment files from storage", {
			projectId,
			deletedCount,
		});
	}
}

// Soft-deletes projects that belong to soft-deleted organizations so they go
// through the same storage cleanup as directly deleted projects.
async function markProjectsOfDeletedOrganizations(): Promise<void> {
	const deletedOrgs = await db.query.organization.findMany({
		where: {
			status: { eq: OrganizationStatus.DELETED },
		},
		columns: {
			id: true,
		},
	});

	if (deletedOrgs.length === 0) {
		return;
	}

	const projects = await db.query.project.findMany({
		where: {
			organizationId: { in: deletedOrgs.map((org) => org.id) },
			status: { ne: ProjectStatus.DELETED },
		},
		columns: {
			id: true,
		},
	});

	if (projects.length === 0) {
		return;
	}

	await db
		.update(tables.project)
		.set({ status: ProjectStatus.DELETED })
		.where(
			inArray(
				tables.project.id,
				projects.map((project) => project.id),
			),
		);

	logger.info("Marked projects of deleted organizations for cleanup", {
		count: projects.length,
	});
}

// Finds soft-deleted projects (status = DELETED, set by the API), removes
// their deployment files from S3, then hard-deletes the project row so the
// deployments cascade. In-progress builds are canceled first and the project
// is retried on a later tick once the build has fully stopped.
export async function cleanupDeletedProjects(): Promise<void> {
	await markProjectsOfDeletedOrganizations();

	const deletedProjects = await db.query.project.findMany({
		where: {
			status: { eq: ProjectStatus.DELETED },
		},
		columns: {
			id: true,
		},
	});

	for (const project of deletedProjects) {
		try {
			const deployments = await db.query.deployment.findMany({
				where: {
					projectId: { eq: project.id },
				},
				columns: {
					id: true,
					status: true,
				},
			});

			const hasInProgress = deployments.some((deployment) =>
				IN_PROGRESS_STATUSES.includes(deployment.status),
			);

			if (hasInProgress) {
				await db
					.update(tables.deployment)
					.set({ status: DeploymentStatus.CANCELED })
					.where(
						and(
							eq(tables.deployment.projectId, project.id),
							inArray(tables.deployment.status, IN_PROGRESS_STATUSES),
						),
					);
				continue;
			}

			// Wait until the cancel manager has fully stopped any build that is
			// still running in this process.
			if (
				deployments.some((deployment) => runningDeployments.has(deployment.id))
			) {
				continue;
			}

			// The sandbox control plane destroys a deleted project's sandboxes
			// (including the provider's machines and disks). Deleting the project
			// first would cascade the rows away and orphan them.
			const liveSandbox = await db.query.sandbox.findFirst({
				where: {
					projectId: { eq: project.id },
					status: { ne: SandboxStatus.DESTROYED },
				},
				columns: { id: true },
			});
			if (liveSandbox) {
				continue;
			}

			await deleteProjectStorage(project.id);

			await db.delete(tables.project).where(eq(tables.project.id, project.id));

			logger.info("Cleaned up deleted project", { projectId: project.id });
		} catch (error) {
			logger.error(
				"Failed to clean up deleted project",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}
