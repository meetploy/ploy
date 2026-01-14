import { acquireLock as baseAcquireLock, releaseLock } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { ensureError } from "@meetploy/shared";

export { releaseLock, hasErrorCode } from "@meetploy/db";

// Deployment timeout configuration (in minutes)
const DEPLOYMENT_TIMEOUT_MINUTES =
	process.env.NODE_ENV === "production" ? 10 : 2;

export async function acquireLock(key: string): Promise<boolean> {
	return await baseAcquireLock(key, DEPLOYMENT_TIMEOUT_MINUTES);
}

export class Semaphore {
	private permits: number;
	private waiting: Array<() => void> = [];

	public constructor(permits: number) {
		this.permits = permits;
	}

	public async acquire(): Promise<void> {
		if (this.permits > 0) {
			this.permits--;
			return;
		}

		return await new Promise<void>((resolve) => {
			this.waiting.push(resolve);
		});
	}

	public release(): void {
		const nextResolve = this.waiting.shift();
		if (nextResolve) {
			nextResolve();
		} else {
			this.permits++;
		}
	}

	public getAvailablePermits(): number {
		return this.permits;
	}
}

export interface RunningDeployment {
	deploymentId: string;
	lockKey: string;
	branchLockKey: string | null;
}

// Store for tracking running deployments
export const runningDeployments = new Map<string, RunningDeployment>();

export async function releaseDeploymentLocks(
	deployment: RunningDeployment,
): Promise<void> {
	if (deployment.branchLockKey) {
		try {
			await releaseLock(deployment.branchLockKey);
			logger.info("Released branch lock for deployment", {
				deploymentId: deployment.deploymentId,
				branchLockKey: deployment.branchLockKey,
			});
		} catch (error) {
			logger.error(
				"Failed to release branch lock for deployment",
				ensureError(error),
			);
		}
	}

	try {
		await releaseLock(deployment.lockKey);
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
