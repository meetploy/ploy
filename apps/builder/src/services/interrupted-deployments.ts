import { setTimeout as sleep } from "node:timers/promises";

import { addLogEntry } from "@/utils/add-log-entry.js";

import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	renewLock,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { IN_PROGRESS_STATUSES } from "./deployment-queue.js";
import { releaseDeploymentLocks, runningDeployments } from "./lock-manager.js";
import { reportDeploymentFailureToGitHub } from "./timeout-manager.js";

export const BUILDER_SHUTDOWN_MESSAGE =
	"The builder restarted while this deployment was in progress. Redeploy to try again.";

/** Upper bound on reporting one interrupted deployment to GitHub. */
const GITHUB_REPORT_TIMEOUT_MS = 15_000;

/**
 * Fails deployments that are still running when the builder must exit and
 * releases their locks. Exiting with them held would leave the deployment
 * "building" and its branch locked until the lease expires with the deployment
 * timeout, blocking every later build of that branch.
 */
export async function failInterruptedDeployments(): Promise<number> {
	let failed = 0;
	for (const deployment of [...runningDeployments.values()]) {
		// The job may still unwind later; once removed it no longer owns the
		// deployment and leaves its status alone.
		runningDeployments.delete(deployment.deploymentId);
		try {
			// A lost lease means another builder took the deployment over.
			if (!(await renewLock(deployment.lockKey, deployment.lockOwner))) {
				continue;
			}
			const [row] = await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.FAILURE,
					errorMessage: BUILDER_SHUTDOWN_MESSAGE,
					completedAt: new Date(),
				})
				.where(
					and(
						eq(tables.deployment.id, deployment.deploymentId),
						inArray(tables.deployment.status, IN_PROGRESS_STATUSES),
					),
				)
				.returning();
			if (!row) {
				continue;
			}
			failed++;
			logger.warn("Failed deployment interrupted by builder shutdown", {
				deploymentId: deployment.deploymentId,
			});
			addLogEntry(
				deployment.deploymentId,
				BuildLogLevel.ERROR,
				`Deployment failed: ${BUILDER_SHUTDOWN_MESSAGE}`,
			);
			await Promise.race([
				reportDeploymentFailureToGitHub(row, "Builder restarted mid-deploy"),
				sleep(GITHUB_REPORT_TIMEOUT_MS, undefined, { ref: false }),
			]);
		} catch (error) {
			logger.error("Could not fail interrupted deployment", {
				deploymentId: deployment.deploymentId,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			await releaseDeploymentLocks(deployment).catch((error: unknown) =>
				logger.error("Could not release interrupted deployment locks", {
					deploymentId: deployment.deploymentId,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	}
	return failed;
}
