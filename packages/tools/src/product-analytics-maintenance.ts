import {
	productAnalyticsBudget,
	productAnalyticsDeletedEvent,
	productAnalyticsEvent,
	sql,
	withStatementTimeout,
	productAnalyticsPerson,
	productAnalyticsAlias,
	analyticsWebLink,
	analyticsRequestLink,
} from "@meetploy/db";

export function analyticsCleanupLimit(limit: number): number {
	if (!Number.isFinite(limit) || limit < 1) {
		throw new RangeError("Analytics cleanup limit must be positive and finite");
	}
	return Math.min(10000, Math.floor(limit));
}

/**
 * Deletes up to `limit` expired rows from each table. Returns the most rows it
 * deleted from one of them, so more are left while that is the limit.
 */
export async function cleanupExpiredProductAnalytics(
	limit = 1000,
	now = new Date(),
): Promise<number> {
	const bounded = analyticsCleanupLimit(limit);
	if (!Number.isFinite(now.getTime())) {
		throw new RangeError("Invalid analytics cleanup time");
	}
	const cutoff = now.toISOString();
	const oldestBudgetMonth = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1),
	)
		.toISOString()
		.slice(0, 7);
	return await withStatementTimeout(2500, async (tx) => {
		const events = await tx.execute(
			sql`DELETE FROM ${productAnalyticsEvent} WHERE ctid IN (SELECT ctid FROM ${productAnalyticsEvent} WHERE expires_at <= ${cutoff}::timestamp ORDER BY expires_at LIMIT ${bounded} FOR UPDATE SKIP LOCKED)`,
		);
		const budgets = await tx.execute(
			sql`DELETE FROM ${productAnalyticsBudget} WHERE ctid IN (SELECT ctid FROM ${productAnalyticsBudget} WHERE month < ${oldestBudgetMonth} LIMIT ${bounded} FOR UPDATE SKIP LOCKED)`,
		);
		let most = Math.max(events.rowCount ?? 0, budgets.rowCount ?? 0);
		for (const table of [
			productAnalyticsDeletedEvent,
			productAnalyticsAlias,
			analyticsWebLink,
			analyticsRequestLink,
			productAnalyticsPerson,
		]) {
			const result = await tx.execute(
				sql`DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE expires_at <= ${cutoff}::timestamp LIMIT ${bounded} FOR UPDATE SKIP LOCKED)`,
			);
			most = Math.max(most, result.rowCount ?? 0);
		}
		return most;
	});
}
