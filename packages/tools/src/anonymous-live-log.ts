import { randomUUID } from "node:crypto";

import { LiveLogLevel, sql, tables } from "@meetploy/db";
import { fullHour } from "@meetploy/shared";

import type { db } from "@meetploy/db";

type Transaction = Pick<typeof db, "insert" | "query">;

export interface AnonymousLiveLog
	extends Pick<
		typeof tables.liveLog.$inferInsert,
		"id" | "deploymentId" | "level" | "kind" | "message" | "metadata" | "price"
	> {
	timestamp: Date;
	/** A failure Ploy logged itself, which is not billed. */
	free?: boolean;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Stores console lines of projects whose request logs are off, in the given
 * order: without a URL or a trace, and with no time finer than the full hour.
 *
 * A row that is already stored is left alone, so a batch can be repeated. Has
 * to run in a transaction: until its end no other one gets a later `sequence`
 * of the same deployment, so whoever reads by it never skips a row.
 */
export async function insertAnonymousLiveLogs(
	tx: Transaction,
	logs: AnonymousLiveLog[],
): Promise<void> {
	if (logs.length === 0) {
		return;
	}
	const counts = new Map<string, number>();
	for (const { deploymentId } of logs) {
		counts.set(deploymentId, (counts.get(deploymentId) ?? 0) + 1);
	}
	const { liveLogSequence } = tables;
	const reserved = await tx
		.insert(liveLogSequence)
		.values(
			[...counts]
				.map(([deploymentId, last]) => ({ deploymentId, last }))
				// Always in the same order, so that two workers cannot deadlock.
				.sort((a, b) => compare(a.deploymentId, b.deploymentId)),
		)
		.onConflictDoUpdate({
			target: liveLogSequence.deploymentId,
			set: { last: sql`${liveLogSequence.last} + excluded.last` },
		})
		.returning();
	const previous = new Map(
		reserved.map(({ deploymentId, last }) => [
			deploymentId,
			last - (counts.get(deploymentId) ?? 0),
		]),
	);

	const stored = await tx
		.insert(tables.liveLog)
		.values(
			logs.map(({ free, timestamp, ...log }) => {
				const hour = fullHour(timestamp);
				const sequence = (previous.get(log.deploymentId) ?? 0) + 1;
				previous.set(log.deploymentId, sequence);
				return {
					...log,
					// The default contains the time.
					id: log.id ?? randomUUID(),
					requestUrl: "",
					createdAt: hour,
					timestamp: hour,
					billedAt: free ? hour : null,
					sequence,
				};
			}),
		)
		.onConflictDoNothing()
		.returning({
			deploymentId: tables.liveLog.deploymentId,
			level: tables.liveLog.level,
			timestamp: tables.liveLog.timestamp,
		});

	await countErrors(
		tx,
		stored.filter((log) => log.level === LiveLogLevel.ERROR),
	);
}

/**
 * Adds errors to the hourly buckets behind the charts. The aggregation job
 * finds new rows by the exact time they were stored, which these do not have.
 */
async function countErrors(
	tx: Transaction,
	errors: { deploymentId: string; timestamp: Date }[],
): Promise<void> {
	if (errors.length === 0) {
		return;
	}
	const deployments = await tx.query.deployment.findMany({
		where: { id: { in: errors.map((error) => error.deploymentId) } },
		columns: { id: true, projectId: true },
	});
	const projects = new Map(deployments.map((row) => [row.id, row.projectId]));
	const { projectAnalyticsHourly: hourly } = tables;
	const buckets = new Map<string, typeof hourly.$inferInsert>();
	for (const { deploymentId, timestamp } of errors) {
		const projectId = projects.get(deploymentId);
		if (!projectId) {
			continue;
		}
		const key = `${deploymentId}:${timestamp.toISOString()}`;
		const count = (buckets.get(key)?.errors ?? 0) + 1;
		buckets.set(key, {
			id: randomUUID(),
			createdAt: timestamp,
			updatedAt: timestamp,
			processedAt: timestamp,
			periodStart: timestamp,
			projectId,
			deploymentId,
			errors: count,
			liveLogErrors: count,
		});
	}
	if (buckets.size === 0) {
		return;
	}
	await tx
		.insert(hourly)
		.values(
			[...buckets].sort(([a], [b]) => compare(a, b)).map(([, row]) => row),
		)
		.onConflictDoUpdate({
			target: [hourly.projectId, hourly.deploymentId, hourly.periodStart],
			set: {
				errors: sql`${hourly.errors} + excluded.errors`,
				liveLogErrors: sql`${hourly.liveLogErrors} + excluded.live_log_errors`,
				processedAt: sql`coalesce(${hourly.processedAt}, excluded.processed_at)`,
				// Kept, or it would be the time of this error.
				updatedAt: sql`${hourly.updatedAt}`,
			},
		});
}
