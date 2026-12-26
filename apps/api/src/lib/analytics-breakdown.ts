import { AnalyticsDimension, db, sql } from "@meetploy/db";
import { readCountedHours } from "@meetploy/db/counted-requests";

export interface BreakdownRow {
	key: string;
	count: number;
}

/**
 * Sum a breakdown dimension across every hourly bucket in range.
 *
 * Counts are stored per (deployment, hour, dimension, key) so they stay additive
 * as the aggregator folds in new traffic. Truncating to the top N happens here,
 * at read time, rather than per hour — truncating per hour and then summing
 * hours would drop long-tail keys and no longer reconcile with totalRequests.
 */
export async function sumBreakdown(
	projectIds: string[],
	dimension: AnalyticsDimension,
	threshold: Date,
	limit?: number,
): Promise<BreakdownRow[]> {
	if (projectIds.length === 0) {
		return [];
	}

	// Built as an explicit list: embedding a JavaScript array in a `sql` template
	// expands it to a bare parameter list, which is not a valid operand for
	// `= any(...)`.
	const ids = sql.join(
		projectIds.map((id) => sql`${id}`),
		sql`, `,
	);

	// `period_start` is `timestamp without time zone`, and Drizzle stores those
	// from the UTC components of a Date. Binding a Date straight into raw SQL
	// goes through node-postgres instead, which uses the *local* components — so
	// the bound would shift by the host's UTC offset. Pass an explicit UTC
	// literal to keep both sides on the same basis.
	const from = sql`${threshold.toISOString()}::timestamp`;

	const result = await db.execute(sql`
		select ab.key as key, sum(ab.count)::int as count
		from analytics_breakdown as ab
		join deployment as d on d.id = ab.deployment_id
		where d.project_id in (${ids})
			and ab.period_start >= ${from}
			and ab.dimension = ${dimension}
		group by ab.key
		order by sum(ab.count) desc
		${limit === undefined ? sql`` : sql`limit ${limit}`}
	`);

	return result.rows as unknown as BreakdownRow[];
}

/**
 * Responses per status code. Requests that were only counted are known by the
 * class of their status, such as "2xx".
 */
export async function sumStatusCodes(projectIds: string[], since: Date) {
	const [logged, counted] = await Promise.all([
		sumBreakdown(projectIds, AnalyticsDimension.STATUS_CODE, since),
		readCountedHours(db, projectIds, since),
	]);
	const counts = new Map(logged.map((row) => [row.key, row.count]));
	for (const { statusClasses } of counted) {
		for (const [key, count] of Object.entries(statusClasses)) {
			if (count > 0) {
				counts.set(key, (counts.get(key) ?? 0) + count);
			}
		}
	}
	return [...counts]
		.map(([statusCode, count]) => ({ statusCode, count }))
		.sort((a, b) => a.statusCode.localeCompare(b.statusCode));
}
