import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	OrganizationStatus,
	ProjectStatus,
	tables,
	withStatementTimeout,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { IN_PROGRESS_STATUSES } from "./deployment-processor.js";
import { runningDeployments } from "./lock-manager.js";
import { getS3Client } from "./upload.js";

/** Rows removed per statement when draining a project's child tables. */
const CHILD_BATCH_SIZE = 1000;
/**
 * Max batches per child table per pass. Bounds how much a single huge project
 * can do in one tick; the rest is drained on a later tick.
 */
const MAX_CHILD_BATCHES = 25;
/** Per-statement timeout so a contended batch fails fast instead of piling up. */
const CHILD_DELETE_TIMEOUT_MS = 30_000;
/** First backoff delay after a project fails to clean up. */
const RETRY_BASE_MS = 30_000;
/** Upper bound for the exponential cleanup backoff. */
const RETRY_MAX_MS = 15 * 60_000;

interface CleanupFailure {
	failures: number;
	nextAttemptAt: number;
}

/**
 * Backoff state per project. Without it a project whose delete keeps failing
 * (statement timeout, lock contention) is retried on every one-second tick of
 * the builder loop, which hammers the database indefinitely.
 */
const cleanupFailures = new Map<string, CleanupFailure>();

function recordCleanupFailure(projectId: string): number {
	const failures = (cleanupFailures.get(projectId)?.failures ?? 0) + 1;
	const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);

	cleanupFailures.set(projectId, {
		failures,
		nextAttemptAt: Date.now() + delay,
	});

	return delay;
}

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

/**
 * Run a batched delete until it drains or hits the per-pass batch limit.
 * Returns whether the table is fully drained.
 */
async function drainTable(
	projectId: string,
	table: string,
	deleteBatch: () => Promise<number>,
): Promise<boolean> {
	for (let batch = 0; batch < MAX_CHILD_BATCHES; batch++) {
		const rowCount = await deleteBatch();

		if (rowCount < CHILD_BATCH_SIZE) {
			return true;
		}
	}

	logger.info("Project cleanup hit batch limit, continuing on a later tick", {
		projectId,
		table,
	});
	return false;
}

/**
 * Remove the high-volume child rows of a project in small batches before the
 * project row itself is deleted.
 *
 * `DELETE FROM project` holds a `FOR UPDATE`-strength lock on the project row
 * for the entire cascade, and every concurrent insert that references the
 * project (cron executions, usage logs) needs `FOR KEY SHARE` on that same row
 * and blocks behind it. Draining the bulk of the children first keeps that lock
 * to a short statement instead of a multi-second cascade.
 *
 * Returns whether every child table was fully drained.
 */
async function deleteProjectChildren(
	projectId: string,
	deploymentIds: string[],
): Promise<boolean> {
	let drained = true;

	if (deploymentIds.length > 0) {
		drained = await drainTable(projectId, "request_log", async () => {
			const result = await withStatementTimeout(CHILD_DELETE_TIMEOUT_MS, (tx) =>
				tx
					.delete(tables.requestLog)
					.where(
						inArray(
							tables.requestLog.id,
							tx
								.select({ id: tables.requestLog.id })
								.from(tables.requestLog)
								.where(inArray(tables.requestLog.deploymentId, deploymentIds))
								.limit(CHILD_BATCH_SIZE),
						),
					),
			);
			return result.rowCount ?? 0;
		});

		drained =
			(await drainTable(projectId, "live_log", async () => {
				const result = await withStatementTimeout(
					CHILD_DELETE_TIMEOUT_MS,
					(tx) =>
						tx
							.delete(tables.liveLog)
							.where(
								inArray(
									tables.liveLog.id,
									tx
										.select({ id: tables.liveLog.id })
										.from(tables.liveLog)
										.where(inArray(tables.liveLog.deploymentId, deploymentIds))
										.limit(CHILD_BATCH_SIZE),
								),
							),
				);
				return result.rowCount ?? 0;
			})) && drained;

		drained =
			(await drainTable(projectId, "build_log", async () => {
				const result = await withStatementTimeout(
					CHILD_DELETE_TIMEOUT_MS,
					(tx) =>
						tx
							.delete(tables.buildLog)
							.where(
								inArray(
									tables.buildLog.id,
									tx
										.select({ id: tables.buildLog.id })
										.from(tables.buildLog)
										.where(inArray(tables.buildLog.deploymentId, deploymentIds))
										.limit(CHILD_BATCH_SIZE),
								),
							),
				);
				return result.rowCount ?? 0;
			})) && drained;
	}

	drained =
		(await drainTable(projectId, "project_analytics_hourly", async () => {
			const result = await withStatementTimeout(CHILD_DELETE_TIMEOUT_MS, (tx) =>
				tx
					.delete(tables.projectAnalyticsHourly)
					.where(
						inArray(
							tables.projectAnalyticsHourly.id,
							tx
								.select({ id: tables.projectAnalyticsHourly.id })
								.from(tables.projectAnalyticsHourly)
								.where(eq(tables.projectAnalyticsHourly.projectId, projectId))
								.limit(CHILD_BATCH_SIZE),
						),
					),
			);
			return result.rowCount ?? 0;
		})) && drained;

	drained =
		(await drainTable(projectId, "cron_execution", async () => {
			const result = await withStatementTimeout(CHILD_DELETE_TIMEOUT_MS, (tx) =>
				tx
					.delete(tables.cronExecution)
					.where(
						inArray(
							tables.cronExecution.id,
							tx
								.select({ id: tables.cronExecution.id })
								.from(tables.cronExecution)
								.where(eq(tables.cronExecution.projectId, projectId))
								.limit(CHILD_BATCH_SIZE),
						),
					),
			);
			return result.rowCount ?? 0;
		})) && drained;

	if (!drained) {
		return false;
	}

	// Deployments last: their own children are gone by now, so each batch is a
	// cheap statement instead of one cascade over every log row.
	return await drainTable(projectId, "deployment", async () => {
		const result = await withStatementTimeout(CHILD_DELETE_TIMEOUT_MS, (tx) =>
			tx
				.delete(tables.deployment)
				.where(
					inArray(
						tables.deployment.id,
						tx
							.select({ id: tables.deployment.id })
							.from(tables.deployment)
							.where(eq(tables.deployment.projectId, projectId))
							.limit(CHILD_BATCH_SIZE),
					),
				),
		);
		return result.rowCount ?? 0;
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

	const deletedProjectIds = new Set(deletedProjects.map((p) => p.id));
	for (const projectId of cleanupFailures.keys()) {
		if (!deletedProjectIds.has(projectId)) {
			cleanupFailures.delete(projectId);
		}
	}

	for (const project of deletedProjects) {
		const failure = cleanupFailures.get(project.id);
		if (failure && Date.now() < failure.nextAttemptAt) {
			continue;
		}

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

			const drained = await deleteProjectChildren(
				project.id,
				deployments.map((deployment) => deployment.id),
			);

			// Children still remain; finish them on the next tick so the project
			// row delete stays a short statement.
			if (!drained) {
				continue;
			}

			await db.delete(tables.project).where(eq(tables.project.id, project.id));

			cleanupFailures.delete(project.id);

			logger.info("Cleaned up deleted project", { projectId: project.id });
		} catch (error) {
			const retryInMs = recordCleanupFailure(project.id);

			logger.error("Failed to clean up deleted project", {
				error: error instanceof Error ? error : new Error(String(error)),
				projectId: project.id,
				failures: cleanupFailures.get(project.id)?.failures,
				retryInMs,
			});
		}
	}
}
