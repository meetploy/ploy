/**
 * Destroys sandboxes nobody will come back to, so customer disks don't sit at
 * the provider indefinitely:
 *  - suspended or stopped sandboxes idle longer than SANDBOX_RETENTION_DAYS
 *    (default 30; 0 disables),
 *  - with the boat provider, Boat sandboxes this control plane created whose
 *    record is gone or destroyed (e.g. a crash between create and save).
 * sweepDeletedProjects destroys every sandbox of a deleted project, and
 * reconcileProviderState separately marks records destroyed when their Boat
 * machine is already gone.
 */
import {
	acquireLock,
	releaseLock,
	db,
	ProjectStatus,
	SandboxStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	isCreationAbandonable,
	PRIVATE_EXECUTION_SANDBOX_PREFIX,
} from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";
import { refusedHandles } from "./deletion-refusals.js";
import { manager, runtime } from "./manager.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Boat sandboxes younger than this may still be mid-launch; leave them be. */
const ORPHAN_MIN_AGE_MS = 30 * 60 * 1000;
const RECONCILE_BATCH = 100;

type SandboxRow = Awaited<ReturnType<typeof db.query.sandbox.findMany>>[number];

function scopeOf(
	row: Pick<SandboxRow, "organizationId" | "projectId" | "externalId">,
) {
	return {
		organizationId: row.organizationId,
		projectId: row.projectId,
		bindingName: "Sandbox",
		externalId: row.externalId,
	};
}

async function destroyRow(
	row: SandboxRow,
	reason: string,
	idleBefore?: Date,
): Promise<boolean> {
	try {
		const destroyed = await manager.destroy(scopeOf(row), idleBefore);
		if (!destroyed) {
			return false;
		}
		logger.info("Sandbox destroyed by retention", {
			sandboxId: row.id,
			reason,
		});
		return true;
	} catch (error) {
		logger.warn("Retention could not destroy sandbox", {
			sandboxId: row.id,
			reason,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

export async function sweepRetention(
	retentionDays = Number(process.env.SANDBOX_RETENTION_DAYS ?? 30),
): Promise<number> {
	let destroyed = 0;

	if (retentionDays > 0) {
		const cutoff = new Date(Date.now() - retentionDays * DAY_MS);
		const stale = await db.query.sandbox.findMany({
			where: {
				status: { in: [SandboxStatus.SLEEPING, SandboxStatus.STOPPED] },
				lastActiveAt: { lt: cutoff },
			},
		});
		for (const row of stale) {
			destroyed += Number(await destroyRow(row, "retention", cutoff));
		}
	}

	if (runtime instanceof BoatRuntime) {
		destroyed += await reconcileBoat(runtime);
	}

	return destroyed;
}

/**
 * Destroys the sandboxes of deleted projects. The builder's project cleanup
 * waits for this, and until then the project's repository can't be deleted.
 */
export async function sweepDeletedProjects(): Promise<number> {
	const projects = await db.query.project.findMany({
		where: { status: { eq: ProjectStatus.DELETED } },
		columns: { id: true },
	});
	if (projects.length === 0) {
		return 0;
	}
	const sandboxes = await db.query.sandbox.findMany({
		where: {
			projectId: { in: projects.map((project) => project.id) },
			status: { ne: SandboxStatus.DESTROYED },
		},
	});
	let destroyed = 0;
	for (const row of sandboxes) {
		destroyed += Number(await destroyRow(row, "project-deleted"));
	}
	return destroyed;
}

/** Delete Boat sandboxes this control plane created but no longer tracks. */
async function reconcileBoat(boat: BoatRuntime): Promise<number> {
	const sandboxes = await boat.listPloySandboxes();
	if (sandboxes.length === 0) {
		return 0;
	}
	const rows = await db.query.sandbox.findMany({
		where: { id: { in: sandboxes.map((sandbox) => sandbox.recordId) } },
		columns: { id: true, status: true, containerId: true },
	});
	const tracked = new Map(rows.map((row) => [row.id, row]));
	// These have a retry of their own.
	const refused = await refusedHandles(
		sandboxes.map((sandbox) => sandbox.sandboxId),
	);
	let deleted = 0;
	for (const sandbox of sandboxes) {
		if (Date.now() - sandbox.createdAt.getTime() < ORPHAN_MIN_AGE_MS) {
			continue;
		}
		const row = tracked.get(sandbox.recordId);
		const orphan =
			!row ||
			row.status === SandboxStatus.DESTROYED ||
			(row.containerId !== null && row.containerId !== sandbox.sandboxId);
		if (!orphan || refused.has(sandbox.sandboxId)) {
			continue;
		}
		try {
			const outcome = await boat.destroy(
				sandbox.sandboxId,
				"",
				sandbox.recordId,
			);
			if (outcome === "refused") {
				logger.info("Orphaned Boat sandbox stopped, deletion refused", {
					sandboxId: sandbox.sandboxId,
					recordId: sandbox.recordId,
				});
				continue;
			}
			deleted++;
			logger.info("Deleted orphaned Boat sandbox", {
				sandboxId: sandbox.sandboxId,
				recordId: sandbox.recordId,
			});
		} catch (error) {
			logger.warn("Could not delete orphaned Boat sandbox", {
				sandboxId: sandbox.sandboxId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return deleted;
}

let reconcileCursor = "";

/**
 * Retire records whose Boat machine is gone (TTL expiry, cancellation or a
 * deletion outside Ploy). Reads provider state only and never deletes provider
 * machines. Each run inspects at most `limit` records, walking all of them in
 * id order across runs. Records touched or created within ORPHAN_MIN_AGE_MS,
 * protected records and unknown creation outcomes are left alone.
 */
export async function reconcileProviderState(
	limit = RECONCILE_BATCH,
): Promise<number> {
	if (!(runtime instanceof BoatRuntime)) {
		return 0;
	}
	const boat = runtime;
	const settledBefore = new Date(Date.now() - ORPHAN_MIN_AGE_MS);
	const rows = await db.query.sandbox.findMany({
		where: {
			id: { gt: reconcileCursor },
			status: { ne: SandboxStatus.DESTROYED },
			containerId: { isNotNull: true },
			protectedLease: { isNull: true },
			lastActiveAt: { lt: settledBefore },
		},
		orderBy: { id: "asc" },
		limit,
		columns: {
			id: true,
			organizationId: true,
			projectId: true,
			externalId: true,
			containerId: true,
			creationAttempt: true,
		},
	});
	reconcileCursor = rows.length < limit ? "" : rows[rows.length - 1].id;
	let retired = 0;
	for (const row of rows) {
		if (
			!row.containerId ||
			row.externalId.startsWith(PRIVATE_EXECUTION_SANDBOX_PREFIX) ||
			row.creationAttempt?.allocatedHandle === null
		) {
			continue;
		}
		const observed = await boat.inspectState(row.containerId);
		if (observed !== "missing" && observed !== "destroyed") {
			continue;
		}
		try {
			const state = await manager.retireMissing(
				scopeOf(row),
				row.containerId,
				settledBefore,
				(handle) => boat.inspectState(handle),
			);
			if (state) {
				retired++;
			}
		} catch (error) {
			logger.warn("Could not reconcile sandbox provider state", {
				sandboxId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return retired;
}

export async function sweepAbandonedBuilds(): Promise<number> {
	let destroyed = 0;
	const builds = await db.query.sandbox.findMany({
		where: {
			status: { in: [SandboxStatus.RUNNING, SandboxStatus.PROVISIONING] },
			externalId: { like: "ploy-build:%" },
		},
	});
	for (const row of builds) {
		const key = row.externalId.replace(/^ploy-build:/, "deployment:branch:");
		const lock = await db.query.lock.findFirst({ where: { key: { eq: key } } });
		const timeout = (process.env.NODE_ENV === "production" ? 60 : 2) * 60_000;
		if (lock && Date.now() - lock.updatedAt.getTime() < timeout) {
			continue;
		}
		// Recheck while holding the branch lock so a new builder cannot launch
		// between the liveness check and stopping the old runtime.
		const owner = await acquireLock(key, timeout / 60_000);
		if (!owner) {
			continue;
		}
		try {
			const scope = {
				organizationId: row.organizationId,
				projectId: row.projectId,
				bindingName: "__ploy_build",
				externalId: row.externalId,
			};
			if (isCreationAbandonable(row.creationAttempt)) {
				destroyed += Number(await destroyRow(row, "unanswered-creation"));
				continue;
			}
			// A finished build keeps its sandbox running for the next push on the
			// branch (keepAlive off, idle sweeper on). With no build process left
			// it is idle, not abandoned: the idle sweeper suspends it later.
			if (!row.keepAlive && !(await manager.hasRunningProcesses(scope))) {
				continue;
			}
			try {
				await manager.stop(scope);
			} catch {
				destroyed += Number(await destroyRow(row, "abandoned-build"));
			}
		} finally {
			await releaseLock(key, owner);
		}
	}

	return destroyed;
}
