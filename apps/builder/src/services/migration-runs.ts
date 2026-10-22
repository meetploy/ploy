import { setTimeout as sleep } from "node:timers/promises";

import {
	db,
	DeploymentMigrationStatus,
	and,
	eq,
	sql,
	tables,
} from "@meetploy/db";

export type MigrationExecutor = "builder" | "migrator";

/**
 * Where a deployment's database work runs. `builder` (default) applies
 * migrations from the build output inside the builder. `migrator` hands it to
 * the isolated `ploy-migrator` service, which reads the SQL from the
 * repository at the deployment's commit.
 */
export function migrationExecutor(): MigrationExecutor {
	const value = process.env.DB_MIGRATIONS_EXECUTOR || "builder";
	if (value !== "builder" && value !== "migrator") {
		throw new Error("DB_MIGRATIONS_EXECUTOR must be builder or migrator");
	}
	return value;
}

export type DeploymentMigrationRow =
	typeof tables.deploymentMigration.$inferSelect;

export async function requestDeploymentMigration(input: {
	deploymentId: string;
	applyMigrations: boolean;
	artifactChecksums: Record<string, string> | null;
}): Promise<void> {
	const reset = {
		status: DeploymentMigrationStatus.PENDING,
		applyMigrations: input.applyMigrations,
		artifactChecksums: input.artifactChecksums,
		logs: [],
		error: null,
		leaseOwner: null,
		leaseExpiresAt: null,
		startedAt: null,
		completedAt: null,
	};
	await db
		.insert(tables.deploymentMigration)
		.values({ deploymentId: input.deploymentId, ...reset })
		.onConflictDoUpdate({
			target: tables.deploymentMigration.deploymentId,
			set: reset,
		});
}

export interface WaitForMigrationOptions {
	/** Throws to abandon waiting, e.g. on cancellation or lost ownership. */
	checkpoint: () => Promise<void>;
	/** Receives the migrator's log lines once each, in the order it wrote them. */
	onLog?: (line: MigrationLogLine) => void;
	pollIntervalMs?: number;
	checkpointIntervalMs?: number;
}

/** Blocks until the migrator finished this deployment's run. */
export async function waitForDeploymentMigration(
	deploymentId: string,
	options: WaitForMigrationOptions,
): Promise<void> {
	const pollIntervalMs = options.pollIntervalMs ?? 1000;
	const checkpointIntervalMs = options.checkpointIntervalMs ?? 5000;
	let lastCheckpoint = 0;
	let relayed = 0;
	for (;;) {
		const run = await db.query.deploymentMigration.findFirst({
			where: { deploymentId: { eq: deploymentId } },
			columns: { status: true, error: true, logs: true },
		});
		if (!run) {
			throw new Error("Database migration request disappeared");
		}
		// The migrator appends every line before completing the run, so the read
		// that sees the final status also holds all of its lines.
		for (const line of run.logs.slice(relayed)) {
			options.onLog?.(line);
		}
		relayed = Math.max(relayed, run.logs.length);
		if (run.status === DeploymentMigrationStatus.SUCCESS) {
			return;
		}
		if (run.status === DeploymentMigrationStatus.FAILURE) {
			throw new Error(run.error ?? "Database migrations failed");
		}
		if (Date.now() - lastCheckpoint >= checkpointIntervalMs) {
			await options.checkpoint();
			lastCheckpoint = Date.now();
		}
		await sleep(pollIntervalMs);
	}
}

/**
 * Claims the oldest pending run, or a running one whose lease expired (its
 * migrator died). Concurrent migrators never claim the same row.
 */
export async function claimDeploymentMigration(
	owner: string,
	leaseMs: number,
): Promise<DeploymentMigrationRow | null> {
	const t = tables.deploymentMigration;
	const leaseSeconds = Math.ceil(leaseMs / 1000);
	const claimed = await db
		.update(t)
		.set({
			status: DeploymentMigrationStatus.RUNNING,
			leaseOwner: owner,
			leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})`,
			attempts: sql`${t.attempts} + 1`,
			startedAt: sql`coalesce(${t.startedAt}, now())`,
		})
		.where(
			eq(
				t.id,
				sql`(
					SELECT ${t.id} FROM ${t}
					WHERE ${t.status} = ${DeploymentMigrationStatus.PENDING}
						OR (${t.status} = ${DeploymentMigrationStatus.RUNNING} AND ${t.leaseExpiresAt} < now())
					ORDER BY ${t.createdAt}
					FOR UPDATE SKIP LOCKED
					LIMIT 1
				)`,
			),
		)
		.returning();
	return claimed[0] ?? null;
}

/** Extends the lease; false once another migrator or a re-request took over. */
export async function renewDeploymentMigration(
	id: string,
	owner: string,
	leaseMs: number,
): Promise<boolean> {
	const t = tables.deploymentMigration;
	const renewed = await db
		.update(t)
		.set({
			leaseExpiresAt: sql`now() + make_interval(secs => ${Math.ceil(leaseMs / 1000)})`,
		})
		.where(
			and(
				eq(t.id, id),
				eq(t.leaseOwner, owner),
				eq(t.status, DeploymentMigrationStatus.RUNNING),
			),
		)
		.returning({ id: t.id });
	return renewed.length > 0;
}

export async function completeDeploymentMigration(
	id: string,
	owner: string,
	outcome: { error: string | null },
): Promise<boolean> {
	const t = tables.deploymentMigration;
	const completed = await db
		.update(t)
		.set({
			status: outcome.error
				? DeploymentMigrationStatus.FAILURE
				: DeploymentMigrationStatus.SUCCESS,
			error: outcome.error,
			leaseOwner: null,
			leaseExpiresAt: null,
			completedAt: sql`now()`,
		})
		.where(
			and(
				eq(t.id, id),
				eq(t.leaseOwner, owner),
				eq(t.status, DeploymentMigrationStatus.RUNNING),
			),
		)
		.returning({ id: t.id });
	return completed.length > 0;
}
/**
 * Appends one of the migrator's log lines to its run. The builder relays these
 * into the build log (see waitForDeploymentMigration) instead of the migrator
 * publishing them itself.
 */
export async function appendDeploymentMigrationLog(
	deploymentId: string,
	line: MigrationLogLine,
): Promise<void> {
	const t = tables.deploymentMigration;
	await db
		.update(t)
		.set({ logs: sql`${t.logs} || ${JSON.stringify([line])}::jsonb` })
		.where(eq(t.deploymentId, deploymentId));
}
export type MigrationLogLine = DeploymentMigrationRow["logs"][number];
