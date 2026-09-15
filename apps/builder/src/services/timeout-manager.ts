import {
	and,
	db,
	DeploymentStatus,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	inArray,
	lt,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { DEPLOYMENT_TIMEOUT_MINUTES } from "./deployment-timeout.js";
import {
	createOctokit,
	getDeploymentEnvironmentUrl,
	updateAggregatedCommitStatus,
	updateConsolidatedPrCommentForCommit,
	updateGitHubDeploymentStatus,
} from "./github-status.js";
import {
	forceReleaseLock,
	getProjectBuildLockKey,
	releaseLock,
	runningDeployments,
} from "./lock-manager.js";

import type { Deployment } from "@meetploy/db";

const PENDING_DEPLOYMENT_TIMEOUT_HOURS = 24;

// A timed out deployment never reaches the deployment processor's failure
// handler, so without this the commit status stays stuck on "pending" and the
// PR comment keeps claiming the build is still running.
async function reportTimeoutToGitHub(deployment: Deployment): Promise<void> {
	try {
		const [project] = await db
			.select()
			.from(tables.project)
			.where(eq(tables.project.id, deployment.projectId))
			.limit(1);

		if (!project?.repositoryId) {
			return;
		}

		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, project.repositoryId))
			.limit(1);

		if (!repository) {
			return;
		}

		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.warn("No GitHub token to report timed out deployment", {
				deploymentId: deployment.id,
				repositoryId: repository.id,
			});
			return;
		}

		const octokit = createOctokit(token);
		const [owner, repo] = repository.fullName.split("/");

		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
			repository.id,
			deployment.commitSha,
			deployment.branch,
		);

		if (deployment.githubDeploymentId) {
			const environmentUrl = await getDeploymentEnvironmentUrl(
				project.id,
				deployment.commitSha,
				deployment.branch,
				repository.defaultBranch,
				project.deploymentUrl,
			);

			await updateGitHubDeploymentStatus(
				octokit,
				owner,
				repo,
				deployment.githubDeploymentId,
				"failure",
				environmentUrl,
				"Deployment timed out",
			);
		}

		const appToken = await getGitHubAppInstallationToken(project.repositoryId);
		await updateConsolidatedPrCommentForCommit(
			appToken ? createOctokit(appToken) : octokit,
			project.repositoryId,
			deployment.commitSha,
			deployment.branch,
		);
	} catch (error) {
		logger.error(
			"Failed to report timed out deployment to GitHub",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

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
				logger.info("Marked deployment as timed out", {
					deploymentId: deployment.id,
					status: deployment.status,
				});

				await reportTimeoutToGitHub(timedOut[0]);
			}

			// The build lock is project-scoped, so a blind force-release here could
			// drop the lock of a healthy deployment on another branch and let two
			// builds share the project directory. Release with the owner token when
			// this instance holds it; a lock left behind by a dead worker expires on
			// its own after DEPLOYMENT_TIMEOUT_MINUTES.
			try {
				const buildLockKey = getProjectBuildLockKey(deployment.projectId);
				const running = runningDeployments.get(deployment.id);
				if (running?.buildLockOwner) {
					await releaseLock(buildLockKey, running.buildLockOwner);
					logger.info("Released build lock for timed out deployment", {
						deploymentId: deployment.id,
						buildLockKey,
					});
				}
			} catch (error: unknown) {
				// Lock may not exist, which is fine, but log unexpected errors at warn level
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				const isLockNotFound =
					errorMessage.includes("lock not found") ||
					errorMessage.includes("does not exist");
				if (isLockNotFound) {
					logger.debug(
						"Could not release build lock for timed out deployment (lock not found)",
						{
							deploymentId: deployment.id,
						},
					);
				} else {
					logger.warn(
						"Unexpected error releasing build lock for timed out deployment",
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
				await forceReleaseLock(deploymentLockKey);
				logger.info("Released deployment lock for timed out deployment", {
					deploymentId: deployment.id,
					deploymentLockKey,
				});
			} catch (error: unknown) {
				// Lock may not exist, which is fine, but log unexpected errors at warn level
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				const isLockNotFound =
					errorMessage.includes("lock not found") ||
					errorMessage.includes("does not exist");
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
