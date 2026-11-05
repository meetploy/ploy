import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	lt,
	sql,
	tables,
} from "@meetploy/db";
import { recordPlatformOperation } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { DEPLOYMENT_TIMEOUT_MINUTES } from "./deployment-timeout.js";
import { cancelBuild } from "./executor/sandbox.js";
import { createStatusReporter } from "./github-status-reporter.js";
import { checkSourceMigrationTimeouts } from "./source-migration-processor.js";

import type { Deployment } from "@meetploy/db";

const PENDING_DEPLOYMENT_TIMEOUT_HOURS = 24;

// A deployment failed outside the deployment processor's failure handler (timed
// out, or interrupted by a builder shutdown) needs this, or the commit status
// stays stuck on "pending" and the PR comment keeps claiming the build is
// still running.
export async function reportDeploymentFailure(
	deployment: Deployment,
	description: string,
): Promise<void> {
	try {
		const project = await db.query.project.findFirst({
			where: { id: { eq: deployment.projectId } },
			with: { repository: true },
		});

		if (!project?.repository) {
			return;
		}

		await createStatusReporter(project.repository).onFailure(
			{
				deploymentId: deployment.id,
				projectId: project.id,
				commitSha: deployment.commitSha,
				branch: deployment.branch,
			},
			description,
		);
	} catch (error) {
		logger.error(
			"Failed to report failed deployment to the source provider",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function checkDeploymentTimeouts(): Promise<void> {
	await checkSourceMigrationTimeouts().catch((error: unknown) => {
		logger.error(
			"Error checking source move timeouts",
			error instanceof Error ? error : new Error(String(error)),
		);
	});

	try {
		const now = new Date();
		const basicTimeout = new Date(
			now.getTime() - DEPLOYMENT_TIMEOUT_MINUTES * 60 * 1000,
		);
		const scheduleTimeout = new Date(
			now.getTime() - PENDING_DEPLOYMENT_TIMEOUT_HOURS * 60 * 60 * 1000,
		);

		const buildingDeployments = await db
			.select()
			.from(tables.deployment)
			.where(
				and(
					inArray(tables.deployment.status, [
						DeploymentStatus.SYNCING,
						DeploymentStatus.BUILDING,
						DeploymentStatus.UPLOADING,
					]),
					lt(
						sql`coalesce(${tables.deployment.startedAt}, ${tables.deployment.createdAt})`,
						basicTimeout,
					),
				),
			);

		const pendingDeployments = await db
			.select()
			.from(tables.deployment)
			.where(
				and(
					eq(tables.deployment.status, DeploymentStatus.PENDING),
					lt(tables.deployment.createdAt, scheduleTimeout),
				),
			);

		const timedOutDeployments = [...buildingDeployments, ...pendingDeployments];

		if (timedOutDeployments.length === 0) {
			return;
		}

		logger.info("Found timed out deployments", {
			count: timedOutDeployments.length,
		});

		for (const deployment of timedOutDeployments) {
			const timedOut = await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.TIMEOUT,
					errorMessage: "Deployment timed out",
					completedAt: now,
				})
				.where(
					and(
						eq(tables.deployment.id, deployment.id),
						inArray(tables.deployment.status, [
							DeploymentStatus.SYNCING,
							DeploymentStatus.BUILDING,
							DeploymentStatus.UPLOADING,
							DeploymentStatus.PENDING,
						]),
					),
				)
				.returning();

			// Only report when this run is the one that flipped the status, so a
			// deployment that finished in the meantime keeps its real outcome.
			if (timedOut.length > 0) {
				recordPlatformOperation("deployment", "failure");
				logger.info("Marked deployment as timed out", {
					deploymentId: deployment.id,
					status: deployment.status,
				});

				await reportDeploymentFailure(timedOut[0], "Deployment timed out");
			}

			// The owning processor releases its leases after its consumers and
			// sandbox cleanup finish. Dead workers leave leases to expire.
			if (timedOut.length > 0) {
				await cancelBuild(deployment.id);
			}
		}
	} catch (error) {
		logger.error(
			"Error checking deployment timeouts",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
