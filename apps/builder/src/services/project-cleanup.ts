import { randomUUID } from "node:crypto";

import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

import {
	and,
	db,
	DeploymentStatus,
	eq,
	inArray,
	OrganizationStatus,
	ProjectStatus,
	releaseRecipeOperation,
	SandboxStatus,
	sql,
	storedRecipeLeftovers,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getS3Config } from "@meetploy/shared";

import { IN_PROGRESS_STATUSES } from "./deployment-processor.js";
import { DEPLOYMENT_TIMEOUT_MINUTES } from "./deployment-timeout.js";
import { isShutdownRequested, runningDeployments } from "./lock-manager.js";
import { getS3Client } from "./upload.js";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

/** Projects one builder cleans up at the same time. */
const MAX_LANES = 3;
/**
 * How long a claimed project stays reserved without a sign of life. Must exceed
 * the two storage requests made between renewals.
 */
const CLAIM_MS = 3 * MINUTE_MS;
const STORAGE_REQUEST_TIMEOUT_MS = 30 * SECOND_MS;

const FIRST_RETRY_MS = MINUTE_MS;
const MAX_RETRY_MS = HOUR_MS;

const FIRST_WAIT_MS = 5 * SECOND_MS;
const MAX_WAIT_MS = MINUTE_MS;
/** Waiting longer than this is reported and backed off like a failure. */
const NORMAL_WAIT_MS = 2 * HOUR_MS;
/**
 * The sandbox control plane settles recipe operations within minutes. If none
 * does (its sweeps are off, or its provider keeps failing), the builder stops
 * waiting and records what may be left.
 */
const RECIPE_SETTLE_LIMIT_MS = 24 * HOUR_MS;
/** Pause after the pass itself failed, e.g. before the migration has run. */
const PASS_RETRY_MS = 30 * SECOND_MS;
const STOP_TIMEOUT_MS = 10 * SECOND_MS;

const cleanup = tables.projectCleanup;
type Claim = Pick<
	typeof cleanup.$inferSelect,
	| "projectId"
	| "createdAt"
	| "attempts"
	| "waitingSince"
	| "storageDeletedAt"
	| "lastReason"
> & { token: string };

const lanes = new Set<Promise<void>>();
let stopping = new AbortController();
let pausedUntil = 0;

class ClaimLostError extends Error {}

function later(ms: number) {
	return sql`now() + ${ms} * interval '1 millisecond'`;
}

function claimedBy(claim: Claim) {
	return and(
		eq(cleanup.projectId, claim.projectId),
		eq(cleanup.claimToken, claim.token),
	);
}

export function cleanupRetryDelayMs(attempts: number): number {
	return Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempts - 1));
}

async function renewClaim(claim: Claim): Promise<void> {
	const renewed = await db
		.update(cleanup)
		.set({ nextAttemptAt: later(CLAIM_MS) })
		.where(claimedBy(claim))
		.returning({ projectId: cleanup.projectId });
	if (renewed.length === 0) {
		throw new ClaimLostError();
	}
}

async function deleteProjectStorage(claim: Claim): Promise<void> {
	const { projectId } = claim;
	const { bucket, accessKeyId, secretAccessKey } = getS3Config();
	if (!bucket || !accessKeyId || !secretAccessKey) {
		logger.warn("S3 not configured, skipping storage cleanup for project", {
			projectId,
		});
		return;
	}

	const s3Client = getS3Client();
	const prefix = `sites/${projectId}/`;
	const options = () => ({
		abortSignal: AbortSignal.any([
			stopping.signal,
			AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
		]),
	});

	let continuationToken: string | undefined;
	let deletedCount = 0;

	do {
		await renewClaim(claim);
		const listResponse = await s3Client.send(
			new ListObjectsV2Command({
				Bucket: bucket,
				Prefix: prefix,
				ContinuationToken: continuationToken,
			}),
			options(),
		);

		const objects = (listResponse.Contents ?? [])
			.map((object) => object.Key)
			.filter((key): key is string => !!key)
			.map((key) => ({ Key: key }));

		if (objects.length > 0) {
			const { Errors: errors = [] } = await s3Client.send(
				new DeleteObjectsCommand({
					Bucket: bucket,
					Delete: { Objects: objects },
				}),
				options(),
			);
			if (errors.length > 0) {
				throw new Error(
					`Storage refused to delete ${errors.length} files (${errors[0]?.Code ?? "unknown"})`,
				);
			}
			deletedCount += objects.length;
		}

		continuationToken = listResponse.IsTruncated
			? listResponse.NextContinuationToken
			: undefined;
	} while (continuationToken);

	if (deletedCount > 0) {
		logger.info("Deleted project deployment files from storage", {
			projectId,
			deletedCount,
		});
	}
}

// Soft-deletes projects that belong to soft-deleted organizations so they go
// through the same storage cleanup as directly deleted projects.
async function markProjectsOfDeletedOrganizations(): Promise<void> {
	const deletedOrgs = await db.query.organization.findMany({
		where: {
			status: { eq: OrganizationStatus.DELETED },
		},
		columns: {
			id: true,
		},
	});

	if (deletedOrgs.length === 0) {
		return;
	}

	const projects = await db.query.project.findMany({
		where: {
			organizationId: { in: deletedOrgs.map((org) => org.id) },
			status: { ne: ProjectStatus.DELETED },
		},
		columns: {
			id: true,
		},
	});

	if (projects.length === 0) {
		return;
	}

	await db
		.update(tables.project)
		.set({ status: ProjectStatus.DELETED })
		.where(
			inArray(
				tables.project.id,
				projects.map((project) => project.id),
			),
		);

	logger.info("Marked projects of deleted organizations for cleanup", {
		count: projects.length,
	});
}

// SKIP LOCKED keeps this from waiting for a project another builder is
// deleting at the moment, and from failing on its foreign key afterwards.
async function registerDeletedProjects(): Promise<void> {
	await db.execute(
		sql`INSERT INTO ${cleanup} (project_id)
			SELECT ${tables.project.id} FROM ${tables.project}
			WHERE ${tables.project.status} = ${ProjectStatus.DELETED}
				AND NOT EXISTS (SELECT 1 FROM ${cleanup} WHERE ${cleanup.projectId} = ${tables.project.id})
			FOR KEY SHARE SKIP LOCKED
			ON CONFLICT DO NOTHING`,
	);
}

/**
 * Reserves the project that has been due the longest. The delay lives in the
 * claimed row, so it holds for every builder together and survives restarts.
 */
async function claimNextProject(): Promise<Claim | undefined> {
	const token = randomUUID();
	const [claimed] = await db
		.update(cleanup)
		.set({ claimToken: token, nextAttemptAt: later(CLAIM_MS) })
		.where(
			sql`${cleanup.projectId} = (
				SELECT due.project_id FROM ${cleanup} due
				WHERE due.next_attempt_at <= now()
				ORDER BY due.next_attempt_at
				LIMIT 1
				FOR UPDATE SKIP LOCKED
			)`,
		)
		.returning();
	return claimed ? { ...claimed, token } : undefined;
}

/** Cancels the project's builds; true once no builder works on them anymore. */
async function buildsHaveStopped(projectId: string): Promise<boolean> {
	const canceled = await db
		.update(tables.deployment)
		.set({ status: DeploymentStatus.CANCELED })
		.where(
			and(
				eq(tables.deployment.projectId, projectId),
				inArray(tables.deployment.status, IN_PROGRESS_STATUSES),
			),
		)
		.returning({ id: tables.deployment.id });
	if (canceled.length > 0) {
		return false;
	}

	if (runningDeployments.size > 0) {
		const running = await db.query.deployment.findFirst({
			where: {
				projectId: { eq: projectId },
				id: { in: [...runningDeployments.keys()] },
			},
			columns: { id: true },
		});
		if (running) {
			return false;
		}
	}

	// A canceled build on another builder holds its lock until it has stopped
	// and can still upload files until then.
	const lockedSince = new Date(
		Date.now() - DEPLOYMENT_TIMEOUT_MINUTES * MINUTE_MS,
	);
	const locked = await db.query.lock.findFirst({
		where: {
			updatedAt: { gt: lockedSince },
			RAW: (lock) =>
				sql`${lock.key} IN (SELECT 'deployment:' || ${tables.deployment.id} FROM ${tables.deployment} WHERE ${tables.deployment.projectId} = ${projectId})`,
		},
		columns: { id: true },
	});
	return !locked;
}

/** Removes the project as far as possible; returns what it has to wait for. */
async function cleanUpProject(claim: Claim): Promise<string | null> {
	const { projectId } = claim;

	if (!(await buildsHaveStopped(projectId))) {
		return "a running build has to stop";
	}

	// The sandbox control plane destroys a deleted project's sandboxes
	// (including the provider's machines and disks). Deleting the project
	// first would cascade the rows away and orphan them.
	const liveSandbox = await db.query.sandbox.findFirst({
		where: {
			projectId: { eq: projectId },
			status: { ne: SandboxStatus.DESTROYED },
		},
		columns: { id: true },
	});
	if (liveSandbox) {
		return "the sandbox service has to destroy a sandbox";
	}

	if (!claim.storageDeletedAt) {
		await deleteProjectStorage(claim);
		await db
			.update(cleanup)
			.set({ storageDeletedAt: sql`now()` })
			.where(claimedBy(claim));
	}

	// It also deletes the builder machines behind recipe operations, which the
	// builder has no provider credentials for.
	const operations = await db.query.sandboxRecipeOperation.findMany({
		where: { projectId: { eq: projectId } },
		columns: {
			id: true,
			phase: true,
			state: true,
			errorCode: true,
			leaseOwner: true,
		},
	});
	const maySettle =
		Date.now() - claim.createdAt.getTime() > RECIPE_SETTLE_LIMIT_MS;
	for (const operation of operations) {
		const leftovers = storedRecipeLeftovers(operation);
		if (!maySettle || !(await releaseRecipeOperation(operation, leftovers))) {
			return "the sandbox service has to settle a recipe operation";
		}
		logger.warn(
			"Released a recipe operation the sandbox service did not settle",
			{ projectId, operationId: operation.id, ...leftovers },
		);
	}

	// Counted requests of an existing project are billed to its organization,
	// so they are billed before it goes away.
	const unbilled = await db.query.requestCounterBatch.findFirst({
		where: {
			RAW: (batch) =>
				sql`${batch.deploymentId} IN (SELECT ${tables.deployment.id} FROM ${tables.deployment} WHERE ${tables.deployment.projectId} = ${projectId})`,
		},
		columns: { id: true },
	});
	if (unbilled) {
		return "the worker has to bill counted requests";
	}

	await db.transaction(async (tx) => {
		// Registered issuers hold no evidence until something was allocated
		// under them. Allocations and attempts do, and keep the project.
		await tx
			.delete(tables.trustedBackendIssuer)
			.where(
				sql`${tables.trustedBackendIssuer.projectId} = ${projectId} AND NOT EXISTS (SELECT 1 FROM ${tables.executionAllocation} WHERE ${tables.executionAllocation.issuerId} = ${tables.trustedBackendIssuer.id})`,
			);
		await tx
			.delete(tables.project)
			.where(
				and(
					eq(tables.project.id, projectId),
					eq(tables.project.status, ProjectStatus.DELETED),
				),
			);
	});
	logger.info("Cleaned up deleted project", { projectId });
	return null;
}

function failureReason(error: unknown): string {
	let current = error;
	let message = String(error);
	while (current instanceof Error) {
		const { constraint, table } = current as Error & {
			constraint?: string;
			table?: string;
		};
		if (constraint) {
			return `constraint ${constraint}${table ? ` on ${table}` : ""}`;
		}
		message = `${current.name}: ${current.message}`;
		current = current.cause;
	}
	return message.slice(0, 500);
}

async function postpone(claim: Claim, reason: string, waiting: boolean) {
	const now = Date.now();
	const waitingSince = waiting ? (claim.waitingSince ?? new Date(now)) : null;
	const waitedMs = waitingSince ? now - waitingSince.getTime() : 0;

	if (waiting && waitedMs < NORMAL_WAIT_MS) {
		await db
			.update(cleanup)
			.set({
				claimToken: null,
				nextAttemptAt: later(
					Math.min(MAX_WAIT_MS, Math.max(FIRST_WAIT_MS, waitedMs / 10)),
				),
				waitingSince,
				lastReason: reason,
			})
			.where(claimedBy(claim));
		if (claim.lastReason !== reason) {
			logger.info("Deleted project is waiting for its cleanup", {
				projectId: claim.projectId,
				reason,
			});
		}
		return;
	}

	const attempts = claim.attempts + 1;
	const retryMs = cleanupRetryDelayMs(attempts);
	await db
		.update(cleanup)
		.set({
			claimToken: null,
			attempts,
			nextAttemptAt: later(retryMs),
			waitingSince,
			lastReason: reason,
		})
		.where(claimedBy(claim));
	logger.warn("Could not clean up deleted project", {
		projectId: claim.projectId,
		reason,
		attempt: attempts,
		retryInSeconds: retryMs / SECOND_MS,
	});
}

async function runClaim(claim: Claim): Promise<void> {
	try {
		const waitingFor = await cleanUpProject(claim);
		if (waitingFor) {
			await postpone(claim, waitingFor, true);
		}
	} catch (error) {
		if (error instanceof ClaimLostError) {
			return;
		}
		if (stopping.signal.aborted) {
			await db
				.update(cleanup)
				.set({ claimToken: null, nextAttemptAt: sql`now()` })
				.where(claimedBy(claim));
			return;
		}
		await postpone(claim, failureReason(error), false);
	}
}

async function runLane(first: Claim): Promise<void> {
	let claim: Claim | undefined = first;
	try {
		while (claim) {
			await runClaim(claim);
			claim = undefined;
			if (!stopping.signal.aborted && !isShutdownRequested()) {
				claim = await claimNextProject();
			}
		}
	} catch (error) {
		// The claim runs out by itself and another pass takes the project.
		logger.warn("Project cleanup was interrupted", {
			projectId: claim?.projectId,
			reason: failureReason(error),
		});
	}
}

/**
 * Finds soft-deleted projects (status = DELETED, set by the API) and removes
 * their deployment files and rows in the background, so a slow or blocked
 * project holds up neither the caller nor the other projects. Each project
 * keeps its own schedule: it is looked at again within a minute while it waits
 * for something that is expected to end, and after a growing delay of up to an
 * hour when it failed.
 */
export async function cleanupDeletedProjects(): Promise<void> {
	if (Date.now() < pausedUntil) {
		return;
	}
	try {
		await markProjectsOfDeletedOrganizations();
		await registerDeletedProjects();
		while (lanes.size < MAX_LANES) {
			const claim = await claimNextProject();
			if (!claim) {
				return;
			}
			const lane = runLane(claim).finally(() => lanes.delete(lane));
			lanes.add(lane);
		}
	} catch (error) {
		pausedUntil = Date.now() + PASS_RETRY_MS;
		logger.warn("Could not look for deleted projects to clean up", {
			reason: failureReason(error),
			retryInSeconds: PASS_RETRY_MS / SECOND_MS,
		});
	}
}

/** Stops running cleanups and hands their projects back to the other builders. */
export async function stopProjectCleanup(): Promise<void> {
	stopping.abort();
	await Promise.race([
		Promise.all(lanes),
		new Promise((resolve) => {
			setTimeout(resolve, STOP_TIMEOUT_MS).unref();
		}),
	]);
	stopping = new AbortController();
}
