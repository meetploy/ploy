import { HTTPException } from "hono/http-exception";

import {
	db,
	productAnalyticsAlias,
	productAnalyticsDeletedEvent,
	productAnalyticsDeletion,
	productAnalyticsEvent,
	productAnalyticsPerson,
	productAnalyticsRevenueFact,
	productAnalyticsRevenueInbox,
	sql,
	withStatementTimeout,
} from "@meetploy/db";

import type { ProductAnalyticsDeletionFilter, SQL } from "@meetploy/db";

type Transaction = Parameters<Parameters<typeof withStatementTimeout>[1]>[0];
export const PRODUCT_EVENT_SCOPE = "product";
export const MAX_BULK_DELETE = 50000;
const DAY_MS = 86400000;
/**
 * How long after occurredAt ingest still accepts an event (24 hours) or a
 * revenue fact (30 days). A tombstone lives at least this long, even if a
 * shorter retention expired the deleted row sooner, so a resend can never
 * outlive it.
 */
const PRODUCT_REPLAY_DAYS = 2;
const REVENUE_REPLAY_DAYS = 31;
export function revenueEventScope(sourceId: string): string {
	return `revenue:${sourceId}`;
}
export interface DeletionRange {
	start: string;
	end: string;
	expectedCount: number;
}
export type ProductEventDeletion =
	| { eventId: string }
	| (DeletionRange & { name?: string });
export type RevenueFactDeletion =
	| { sourceId: string; eventId: string }
	| (DeletionRange & { currency?: string });
export interface AnalyticsDeletionResult {
	deleted: number;
	deletedPeople: number;
}
/** IDs an owner deleted in this scope; a resend of one is ignored like a duplicate. */
export async function deletedEventIds(
	tx: Pick<Transaction, "query">,
	projectId: string,
	scope: string,
	eventIds: string[],
): Promise<Set<string>> {
	if (!eventIds.length) {
		return new Set();
	}
	const rows = await tx.query.productAnalyticsDeletedEvent.findMany({
		where: { projectId, scope, eventId: { in: [...new Set(eventIds)] } },
		columns: { eventId: true },
	});
	return new Set(rows.map((row) => row.eventId));
}
function textArray(values: string[]) {
	return sql`${sql.param(values)}::text[]`;
}
async function lockAnalytics(tx: Transaction, projectId: string) {
	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
	);
	const config = await tx.query.productAnalyticsConfig.findFirst({
		where: { projectId },
		columns: { projectId: true, retentionDays: true },
	});
	if (!config) {
		throw new HTTPException(404, {
			message: "Product analytics is not configured",
		});
	}
	return config;
}
/** The same window the explorer lists: retained, unexpired, at most 30 days. */
function deletionWindow(
	range: DeletionRange,
	retentionDays: number,
	now: Date,
): { start: Date; end: Date } {
	const start = new Date(range.start);
	const end = new Date(range.end);
	if (
		!Number.isFinite(start.getTime()) ||
		!Number.isFinite(end.getTime()) ||
		start >= end ||
		end.getTime() - start.getTime() > 30 * DAY_MS ||
		end.getTime() > now.getTime() + 300000
	) {
		throw new HTTPException(400, {
			message: "Invalid analytics time range (maximum 30 days)",
		});
	}
	return {
		start: new Date(
			Math.max(start.getTime(), now.getTime() - retentionDays * DAY_MS),
		),
		end,
	};
}
async function assertMatchCount(
	tx: Transaction,
	table: typeof productAnalyticsEvent | typeof productAnalyticsRevenueFact,
	where: SQL,
	expectedCount: number,
) {
	const result = await tx.execute<{ count: string }>(
		sql`SELECT count(*)::text AS count FROM (SELECT 1 FROM ${table} WHERE ${where} LIMIT ${MAX_BULK_DELETE + 1}) matched`,
	);
	const count = Number(result.rows[0]?.count);
	if (!Number.isSafeInteger(count)) {
		throw new HTTPException(503, {
			message: "Analytics deletion count unavailable",
		});
	}
	if (count > MAX_BULK_DELETE) {
		throw new HTTPException(413, {
			message: "Delete at most 50,000 events at once; narrow the filter",
		});
	}
	if (count !== expectedCount) {
		throw new HTTPException(409, {
			message: `${count.toLocaleString("en-US")} events now match this filter, not ${expectedCount.toLocaleString("en-US")}. Reload and confirm again.`,
		});
	}
}
async function recordDeletion(
	tx: Transaction,
	entry: typeof productAnalyticsDeletion.$inferInsert,
) {
	await tx.insert(productAnalyticsDeletion).values(entry);
}
/** A confirmed bulk delete removes exactly what the owner confirmed, or nothing. */
function assertDeletedCount(deleted: number, expectedCount: number) {
	if (deleted !== expectedCount) {
		throw new HTTPException(409, {
			message: `${deleted.toLocaleString("en-US")} rows matched while deleting, not ${expectedCount.toLocaleString("en-US")}. Nothing was deleted; reload and confirm again.`,
		});
	}
}
/**
 * Identity links exist only while an event from their context does: for
 * every person linked to a touched context, drop each alias whose context has
 * no events left, then the profiles left without aliases.
 */
async function pruneIdentityLinks(
	tx: Transaction,
	projectId: string,
	contexts: string[],
) {
	if (!contexts.length) {
		return 0;
	}
	const pruned = await tx.execute<{ personId: string }>(
		sql`DELETE FROM ${productAnalyticsAlias} a
		WHERE a.project_id = ${projectId}
		AND a.person_id IN (SELECT t.person_id FROM ${productAnalyticsAlias} t WHERE t.project_id = ${projectId} AND t.anonymous_hash = ANY(${textArray(contexts)}))
		AND NOT EXISTS (SELECT 1 FROM ${productAnalyticsEvent} e WHERE e.project_id = a.project_id AND e.anonymous_id = a.anonymous_hash)
		RETURNING a.person_id AS "personId"`,
	);
	const people = [...new Set(pruned.rows.map((row) => row.personId))];
	if (!people.length) {
		return 0;
	}
	const removed = await tx.execute(
		sql`DELETE FROM ${productAnalyticsPerson} p
		WHERE p.project_id = ${projectId}
		AND p.id = ANY(${textArray(people)})
		AND NOT EXISTS (SELECT 1 FROM ${productAnalyticsAlias} a WHERE a.project_id = p.project_id AND a.person_id = p.id)`,
	);
	return removed.rowCount ?? 0;
}
/**
 * Delete product events by ID or by the explorer filter. Every report is read
 * from the remaining events, so totals, journeys and actor counts follow
 * without a rollup to correct. Deleted IDs are remembered until they would
 * have expired, so a client retry is ignored as a duplicate. Monthly quota is
 * not refunded.
 */
export async function deleteAnalyticsEvents(
	projectId: string,
	userId: string,
	target: ProductEventDeletion,
	now = new Date(),
): Promise<AnalyticsDeletionResult> {
	return await withStatementTimeout(30000, async (tx) => {
		const config = await lockAnalytics(tx, projectId);
		let where: SQL;
		let filter: ProductAnalyticsDeletionFilter;
		if ("eventId" in target) {
			where = sql`project_id = ${projectId} AND event_id = ${target.eventId}`;
			filter = { eventId: target.eventId };
		} else {
			const { start, end } = deletionWindow(target, config.retentionDays, now);
			where = sql`project_id = ${projectId}
			AND occurred_at >= ${start.toISOString()}::timestamp
			AND occurred_at < ${end.toISOString()}::timestamp
			AND expires_at > ${now.toISOString()}::timestamp
			${target.name === undefined ? sql`` : sql`AND name = ${target.name}`}`;
			filter = {
				start: target.start,
				end: target.end,
				...(target.name === undefined ? {} : { name: target.name }),
			};
			await assertMatchCount(
				tx,
				productAnalyticsEvent,
				where,
				target.expectedCount,
			);
		}
		const removed = await tx.execute<{ anonymousId: string; count: number }>(
			sql`WITH removed AS (
				DELETE FROM ${productAnalyticsEvent} WHERE ${where}
				RETURNING event_id, anonymous_id, occurred_at, expires_at
			), remembered AS (
				INSERT INTO ${productAnalyticsDeletedEvent} (project_id, scope, event_id, expires_at)
				SELECT ${projectId}, ${PRODUCT_EVENT_SCOPE}, event_id, GREATEST(expires_at, occurred_at + ${sql.raw(`INTERVAL '${PRODUCT_REPLAY_DAYS} days'`)}) FROM removed
				ON CONFLICT DO NOTHING
			)
			SELECT anonymous_id AS "anonymousId", count(*)::int AS count FROM removed GROUP BY anonymous_id`,
		);
		const deleted = removed.rows.reduce((sum, row) => sum + row.count, 0);
		if ("eventId" in target) {
			if (!deleted) {
				throw new HTTPException(404, { message: "Event not found" });
			}
		} else {
			assertDeletedCount(deleted, target.expectedCount);
		}
		const deletedPeople = await pruneIdentityLinks(
			tx,
			projectId,
			removed.rows.map((row) => row.anonymousId),
		);
		await recordDeletion(tx, {
			projectId,
			userId,
			kind: "event",
			filter,
			deleted,
		});
		return { deleted, deletedPeople };
	});
}
/**
 * Delete verified revenue facts and their inbox copies. Revenue totals are
 * summed from the remaining facts, and a re-signed resend of a deleted fact is
 * acknowledged as a duplicate without being stored again.
 */
export async function deleteRevenueFacts(
	projectId: string,
	userId: string,
	target: RevenueFactDeletion,
	now = new Date(),
): Promise<{ deleted: number }> {
	return await withStatementTimeout(30000, async (tx) => {
		const config = await lockAnalytics(tx, projectId);
		let where: SQL;
		let filter: ProductAnalyticsDeletionFilter;
		if ("eventId" in target) {
			where = sql`project_id = ${projectId} AND source_id = ${target.sourceId} AND event_id = ${target.eventId}`;
			filter = { sourceId: target.sourceId, eventId: target.eventId };
		} else {
			const { start, end } = deletionWindow(target, config.retentionDays, now);
			where = sql`project_id = ${projectId}
			AND occurred_at >= ${start.toISOString()}::timestamp
			AND occurred_at < ${end.toISOString()}::timestamp
			AND expires_at > ${now.toISOString()}::timestamp
			${target.currency === undefined ? sql`` : sql`AND currency = ${target.currency}`}`;
			filter = {
				start: target.start,
				end: target.end,
				...(target.currency === undefined ? {} : { currency: target.currency }),
			};
			await assertMatchCount(
				tx,
				productAnalyticsRevenueFact,
				where,
				target.expectedCount,
			);
		}
		const removed = await tx.execute<{ deleted: number }>(
			sql`WITH removed AS (
				DELETE FROM ${productAnalyticsRevenueFact} WHERE ${where}
				RETURNING source_id, event_id, occurred_at, expires_at
			), inbox AS (
				DELETE FROM ${productAnalyticsRevenueInbox} i USING removed r
				WHERE i.project_id = ${projectId} AND i.source_id = r.source_id AND i.event_id = r.event_id
			), remembered AS (
				INSERT INTO ${productAnalyticsDeletedEvent} (project_id, scope, event_id, expires_at)
				SELECT ${projectId}, 'revenue:' || source_id, event_id, GREATEST(expires_at, occurred_at + ${sql.raw(`INTERVAL '${REVENUE_REPLAY_DAYS} days'`)}) FROM removed
				ON CONFLICT DO NOTHING
			)
			SELECT count(*)::int AS deleted FROM removed`,
		);
		const deleted = removed.rows[0]?.deleted ?? 0;
		if ("eventId" in target) {
			if (!deleted) {
				throw new HTTPException(404, { message: "Revenue fact not found" });
			}
		} else {
			assertDeletedCount(deleted, target.expectedCount);
		}
		await recordDeletion(tx, {
			projectId,
			userId,
			kind: "revenue",
			filter,
			deleted,
		});
		return { deleted };
	});
}
export async function listAnalyticsDeletions(projectId: string) {
	return await db.query.productAnalyticsDeletion.findMany({
		where: { projectId },
		columns: {
			id: true,
			userId: true,
			kind: true,
			filter: true,
			deleted: true,
			createdAt: true,
		},
		orderBy: { createdAt: "desc" },
		limit: 50,
	});
}
