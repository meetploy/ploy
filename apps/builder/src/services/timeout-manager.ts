import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	lt,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { releaseLock } from "./lock-manager.js";

// Deployment timeout configuration (in minutes)
const DEPLOYMENT_TIMEOUT_MINUTES =
	process.env.NODE_ENV === "production" ? 10 : 2;
const PENDING_DEPLOYMENT_TIMEOUT_HOURS = 24;

export async function checkDeploymentTimeouts(): Promise<void> {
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
					lt(tables.deployment.createdAt, basicTimeout),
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
			const timeoutDuration =
				deployment.status === DeploymentStatus.PENDING
					? "24 hours"
					: deployment.status === DeploymentStatus.SYNCING ||
						  deployment.status === DeploymentStatus.BUILDING ||
						  deployment.status === DeploymentStatus.UPLOADING
						? "20 minutes"
						: "an unknown period";

			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.TIMEOUT,
					errorMessage: `Deployment timed out after ${timeoutDuration}`,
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
				);

			logger.info("Marked deployment as timed out", {
				deploymentId: deployment.id,
				status: deployment.status,
			});

			// Release branch lock for timed out deployment if it exists
			try {
				const branchLockKey = `deployment:branch:${deployment.projectId}:${deployment.branch}`;
				await releaseLock(branchLockKey);
				logger.info("Released branch lock for timed out deployment", {
					deploymentId: deployment.id,
					branchLockKey,
				});
			} catch (error) {
				// Lock may not exist, which is fine, but log unexpected errors at warn level
				const isLockNotFound =
					error &&
					typeof error === "object" &&
					"message" in error &&
					typeof (error as any).message === "string" &&
					((error as any).message.includes("lock not found") ||
						(error as any).message.includes("does not exist"));
				if (isLockNotFound) {
					logger.debug(
						"Could not release branch lock for timed out deployment (lock not found)",
						{
							deploymentId: deployment.id,
						},
					);
				} else {
					logger.warn(
						"Unexpected error releasing branch lock for timed out deployment",
						{
							deploymentId: deployment.id,
							error: error instanceof Error ? error : new Error(String(error)),
						},
					);
				}
			}

			// Release deployment lock for timed out deployment if it exists
			try {
				const deploymentLockKey = `deployment:${deployment.id}`;
				await releaseLock(deploymentLockKey);
				logger.info("Released deployment lock for timed out deployment", {
					deploymentId: deployment.id,
					deploymentLockKey,
				});
			} catch (error) {
				// Lock may not exist, which is fine, but log unexpected errors at warn level
				const isLockNotFound =
					error &&
					typeof error === "object" &&
					"message" in error &&
					typeof (error as any).message === "string" &&
					((error as any).message.includes("lock not found") ||
						(error as any).message.includes("does not exist"));
				if (isLockNotFound) {
					logger.debug(
						"Could not release deployment lock for timed out deployment (lock not found)",
						{
							deploymentId: deployment.id,
						},
					);
				} else {
					logger.warn(
						"Unexpected error releasing deployment lock for timed out deployment",
						{
							deploymentId: deployment.id,
							error: error instanceof Error ? error : new Error(String(error)),
						},
					);
				}
			}
		}
	} catch (error) {
		logger.error(
			"Error checking deployment timeouts",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
