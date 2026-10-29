import { acquireLock as baseAcquireLock, releaseLock } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { ensureError } from "@meetploy/shared";

import { DEPLOYMENT_TIMEOUT_MINUTES } from "./deployment-timeout.js";

export { releaseLock, forceReleaseLock, hasErrorCode } from "@meetploy/db";

export async function acquireLock(key: string): Promise<string | null> {
	return await baseAcquireLock(key, DEPLOYMENT_TIMEOUT_MINUTES);
}

// Every branch of a project builds inside the same shared directory
// (`ploy-<kind>-<projectId>`), so builds must be serialised per project, not
// per branch: two branches checking out and running `next build` in the same
// tree at once corrupt each other and trip Next's `.next/lock`.
export function getProjectBuildLockKey(projectId: string): string {
	return `deployment:project:${projectId}`;
}

/** Counts free local build slots; callers never wait for one. */
export class Semaphore {
	private permits: number;

	public constructor(permits: number) {
		this.permits = permits;
	}

	/** Take a slot if one is free right now. */
	public tryAcquire(): boolean {
		if (this.permits <= 0) {
			return false;
		}
		this.permits--;
		return true;
	}

	public release(): void {
		this.permits++;
	}

	public getAvailablePermits(): number {
		return this.permits;
	}
}

export interface RunningDeployment {
	deploymentId: string;
	lockKey: string;
	lockOwner: string;
	buildLockKey: string | null;
	buildLockOwner: string | null;
	leaseLost?: boolean;
	shutdownRequested?: boolean;
	finalizationLockOwner?: string;
	finalizationLockKey?: string;
}

// Store for tracking running deployments
export const runningDeployments = new Map<string, RunningDeployment>();

let shutdownRequested = false;

/**
 * Why the builder is stopping: a signal (rollout, scale-down) or a crash
 * (uncaught exception, unhandled rejection).
 */
export type ShutdownCause = "signal" | "crash";

let shutdownCause: ShutdownCause | null = null;

/**
 * Stops new deployment jobs; running ones continue so a draining builder can
 * finish them. Pending deployments stay queued for the other builders.
 */
export function stopAcceptingDeployments(): void {
	shutdownRequested = true;
}

/** Stops new deployment jobs and flags every running one to abort. */
export function requestShutdown(cause: ShutdownCause = "signal"): void {
	stopAcceptingDeployments();
	shutdownCause ??= cause;
	for (const deployment of runningDeployments.values()) {
		deployment.shutdownRequested = true;
	}
}

export function getShutdownCause(): ShutdownCause | null {
	return shutdownCause;
}

export function isShutdownRequested(): boolean {
	return shutdownRequested;
}

export async function releaseDeploymentLocks(
	deployment: RunningDeployment,
): Promise<void> {
	if (deployment.finalizationLockOwner && deployment.finalizationLockKey) {
		await releaseLock(
			deployment.finalizationLockKey,
			deployment.finalizationLockOwner,
		);
	}
	if (deployment.buildLockKey && deployment.buildLockOwner) {
		try {
			await releaseLock(deployment.buildLockKey, deployment.buildLockOwner);
			logger.info("Released build lock for deployment", {
				deploymentId: deployment.deploymentId,
				buildLockKey: deployment.buildLockKey,
			});
		} catch (error) {
			logger.error(
				"Failed to release build lock for deployment",
				ensureError(error),
			);
		}
	}

	try {
		await releaseLock(deployment.lockKey, deployment.lockOwner);
		logger.info("Released deployment lock for deployment", {
			deploymentId: deployment.deploymentId,
			lockKey: deployment.lockKey,
		});
	} catch (error) {
		logger.error(
			"Failed to release deployment lock for deployment",
			ensureError(error),
		);
	}
}
