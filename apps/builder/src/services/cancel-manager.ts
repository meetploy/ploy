import { killActiveProcess } from "@/utils/exec-stream.js";

import { and, db, DeploymentStatus, eq, inArray, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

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
				eq(tables.deployment.status, DeploymentStatus.CANCELED),
			),
		);

	for (const { id: deploymentId } of canceledRows) {
		const killed = killActiveProcess(deploymentId);
		logger.info("Stopping canceled deployment build", {
			deploymentId,
			processKilled: killed,
		});
	}
}
