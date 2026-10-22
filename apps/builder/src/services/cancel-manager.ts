import { and, db, DeploymentStatus, inArray, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { cancelBuild } from "./executor/sandbox.js";
import { runningDeployments } from "./lock-manager.js";

// Detects deployments that were canceled via the API while they are being built
// by this worker and stops the in-progress build immediately by killing its
// active build process. The deployment job's own error handling takes care of
// releasing locks and clearing the running-deployment entry once the build
// process exits. Canceled deployments that were never picked up (still pending)
// need no action here — the pending-deployment poller only processes PENDING.
export async function checkCancelledDeployments(): Promise<void> {
	if (runningDeployments.size === 0) {
		return;
	}

	const runningIds = Array.from(runningDeployments.keys());

	const canceledRows = await db
		.select({ id: tables.deployment.id })
		.from(tables.deployment)
		.where(
			and(
				inArray(tables.deployment.id, runningIds),
				inArray(tables.deployment.status, [
					DeploymentStatus.CANCELED,
					DeploymentStatus.TIMEOUT,
				]),
			),
		);

	for (const { id: deploymentId } of canceledRows) {
		await cancelBuild(deploymentId);
		logger.info("Stopping canceled or timed out deployment build", {
			deploymentId,
		});
	}
}
