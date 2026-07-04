import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { IN_PROGRESS_STATUSES } from "./deployment-processor.js";
import { runningDeployments } from "./lock-manager.js";
import { getS3Client } from "./upload.js";

async function deleteProjectStorage(projectId: string): Promise<void> {
	const bucket = process.env.S3_BUCKET;
	if (
		!bucket ||
		!process.env.S3_ACCESS_KEY_ID ||
		!process.env.S3_SECRET_ACCESS_KEY
	) {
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

// Finds soft-deleted projects (status = DELETED, set by the API), removes
// their deployment files from S3, then hard-deletes the project row so the
// deployments cascade. In-progress builds are canceled first and the project
// is retried on a later tick once the build has fully stopped.
export async function cleanupDeletedProjects(): Promise<void> {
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
