import { setTimeout as sleep } from "node:timers/promises";

import { addLogEntry } from "@/utils/add-log-entry.js";

import {
	and,
	count,
	db,
	DeploymentStatus,
	eq,
	gt,
	inArray,
	like,
	ne,
	notLike,
	renewLock,
	tables,
} from "@meetploy/db";
import { recordPlatformOperation } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { IN_PROGRESS_STATUSES } from "./deployment-queue.js";
import {
	getShutdownCause,
	releaseDeploymentLocks,
	runningDeployments,
} from "./lock-manager.js";
import { reportDeploymentFailure } from "./timeout-manager.js";

/** The builder was told to stop (rollout, scale-down): never the project's fault. */
export const BUILDER_RESTART_REASON =
	"The builder restarted while this deployment was in progress.";

/** The builder crashed: possibly provoked by the deployment itself. */
export const BUILDER_CRASH_REASON =
	"The builder crashed while this deployment was in progress.";

export function builderInterruptionReason(): string {
	return getShutdownCause() === "crash"
		? BUILDER_CRASH_REASON
		: BUILDER_RESTART_REASON;
}

/** Failure message for an interrupted attempt that was not redeployed. */
export function builderShutdownMessage(): string {
	return `${builderInterruptionReason()} Redeploy to try again.`;
}

/** Appended to the failure when a replacement deployment was queued. */
export const AUTO_REDEPLOY_NOTICE =
	"A new deployment was started automatically.";

/**
 * Attempts of one commit on one branch cut short by a builder crash or a lost
 * build sandbox that are redeployed automatically; later such interruptions
 * fail normally so a deployment that keeps crashing the platform can't loop.
 * Attempts interrupted by a builder restart (a rollout) don't count: the
 * deployment can't cause those, and several rollouts in a row would otherwise
 * use up its redeploys.
 */
const MAX_AUTO_REDEPLOYS = 2;

/**
 * Queues a fresh deployment of the same commit after an attempt was cut short
 * by the platform (builder restart, build sandbox lost) rather than by the
 * project. Skipped when a newer deployment of the branch already exists or the
 * commit already used its automatic redeploys. Returns the new deployment id.
 */
export async function redeployInterrupted(
	deploymentId: string,
): Promise<string | null> {
	const [deployment] = await db
		.select()
		.from(tables.deployment)
		.where(eq(tables.deployment.id, deploymentId))
		.limit(1);
	if (!deployment) {
		return null;
	}
	const sameBranch = and(
		eq(tables.deployment.projectId, deployment.projectId),
		eq(tables.deployment.branch, deployment.branch),
	);
	const [newer] = await db
		.select({ n: count() })
		.from(tables.deployment)
		.where(
			and(
				sameBranch,
				// JS dates drop Postgres' microseconds, so the attempt itself would
				// otherwise count as newer than its own truncated timestamp.
				ne(tables.deployment.id, deployment.id),
				gt(tables.deployment.createdAt, deployment.createdAt),
			),
		);
	if ((newer?.n ?? 0) > 0) {
		logger.info("Interrupted deployment superseded; not redeploying", {
			deploymentId,
		});
		return null;
	}
	const [previous] = await db
		.select({ n: count() })
		.from(tables.deployment)
		.where(
			and(
				sameBranch,
				eq(tables.deployment.commitSha, deployment.commitSha),
				like(tables.deployment.errorMessage, `%${AUTO_REDEPLOY_NOTICE}`),
				notLike(tables.deployment.errorMessage, `${BUILDER_RESTART_REASON}%`),
			),
		);
	if ((previous?.n ?? 0) >= MAX_AUTO_REDEPLOYS) {
		logger.warn("Interrupted deployment used its automatic redeploys", {
			deploymentId,
		});
		return null;
	}
	const [created] = await db
		.insert(tables.deployment)
		.values({
			projectId: deployment.projectId,
			commitSha: deployment.commitSha,
			commitMessage: deployment.commitMessage,
			branch: deployment.branch,
			sanitizedBranch: deployment.sanitizedBranch,
			prNumber: deployment.prNumber,
			status: DeploymentStatus.PENDING,
			url: deployment.url,
			clearCache: deployment.clearCache,
		})
		.returning({ id: tables.deployment.id });
	if (!created) {
		return null;
	}
	logger.info("Redeploying interrupted deployment", {
		deploymentId,
		newDeploymentId: created.id,
	});
	return created.id;
}

/** Failure message for an interrupted attempt that was redeployed. */
export function redeployedMessage(reason: string): string {
	return `${reason} ${AUTO_REDEPLOY_NOTICE}`;
}

/** Redeploys an interrupted attempt; errors only mean no automatic redeploy. */
export async function tryRedeployInterrupted(
	deploymentId: string,
): Promise<boolean> {
	try {
		return (await redeployInterrupted(deploymentId)) !== null;
	} catch (error) {
		logger.error("Could not redeploy interrupted deployment", {
			deploymentId,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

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
	const reason = builderInterruptionReason();
	const shutdownMessage = builderShutdownMessage();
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
					errorMessage: shutdownMessage,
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
			recordPlatformOperation("deployment", "failure");
			const redeployed = await tryRedeployInterrupted(deployment.deploymentId);
			const message = redeployed ? redeployedMessage(reason) : shutdownMessage;
			if (redeployed) {
				await db
					.update(tables.deployment)
					.set({ errorMessage: message })
					.where(eq(tables.deployment.id, deployment.deploymentId));
			}
			logger.warn("Failed deployment interrupted by builder shutdown", {
				deploymentId: deployment.deploymentId,
				redeployed,
			});
			addLogEntry(
				deployment.deploymentId,
				BuildLogLevel.ERROR,
				`Deployment failed: ${message}`,
			);
			await Promise.race([
				reportDeploymentFailure(row, "Builder restarted mid-deploy"),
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
