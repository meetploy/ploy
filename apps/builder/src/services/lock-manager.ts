import { and, db, eq, lt, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

// Deployment timeout configuration (in minutes)
const DEPLOYMENT_TIMEOUT_MINUTES =
	process.env.NODE_ENV === "production" ? 10 : 2;

export function hasErrorCode(error: unknown): error is { code: string } {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as any).code === "string"
	);
}

export async function acquireLock(key: string): Promise<boolean> {
	const lockExpiry = new Date(
		Date.now() - DEPLOYMENT_TIMEOUT_MINUTES * 60 * 1000,
	);

	try {
		await db.transaction(async (tx) => {
			// First, delete any expired locks with the same key
			await tx
				.delete(tables.lock)
				.where(
					and(eq(tables.lock.key, key), lt(tables.lock.updatedAt, lockExpiry)),
				);

			// Then try to insert the new lock
			try {
				await tx.insert(tables.lock).values({
					key,
				});
			} catch (insertError) {
				// If the insert failed due to a unique constraint violation within the transaction,
				// another process holds the lock - throw a special error to be caught outside
				const actualError = (insertError as any)?.cause || insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});

		return true;
	} catch (error) {
		// If we threw our special error, return false
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return false;
		}
		// Re-throw unexpected errors so they can be handled upstream
		throw error;
	}
}

export async function releaseLock(key: string): Promise<void> {
	await db.delete(tables.lock).where(eq(tables.lock.key, key));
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
				error instanceof Error ? error : new Error(String(error)),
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
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
