import { z } from "zod";

import { logSlices, newestBuckets } from "@/lib/request-failures.js";

import { db, LiveLogLevel, sql } from "@meetploy/db";
import { groupErrorEvents, MAX_LOG_FIELD_CHARS } from "@meetploy/shared";

import type { tables } from "@meetploy/db";

/**
 * Error-level logs one issues read groups at most, newest first. Grouping
 * happens on read, so this bounds the work for a project that logs errors in
 * a loop; the response says when the window was cut short.
 */
export const MAX_ERROR_EVENTS = 5000;

/** Upper bound on the hourly buckets one issues read scans. */
const MAX_ERROR_BUCKETS = 96;

/** The parser reads no further than a message and a stack, each capped. */
const MAX_PARSED_CHARS = 2 * MAX_LOG_FIELD_CHARS;

/** Bars in each issue's occurrence histogram. */
export const ISSUE_HISTOGRAM_BUCKETS = 24;

const stackFrameSchema = z.object({
	function: z.string().nullable(),
	file: z.string().nullable(),
	line: z.number().nullable(),
	column: z.number().nullable(),
	inApp: z.boolean(),
});

export const errorIssueSchema = z.object({
	fingerprint: z.string(),
	type: z.string().nullable(),
	value: z.string(),
	culprit: z.string().nullable(),
	mechanism: z.enum(["uncaught", "console"]),
	context: z.string().nullable(),
	nonErrorThrown: z.boolean(),
	count: z.number(),
	firstSeen: z.string(),
	lastSeen: z.string(),
	deploymentIds: z.array(z.string()),
	paths: z.array(z.object({ path: z.string(), count: z.number() })),
	frames: z.array(stackFrameSchema),
	events: z.array(
		z.object({
			id: z.string(),
			timestamp: z.string(),
			deploymentId: z.string(),
			path: z.string(),
			traceId: z.string().nullable(),
			value: z.string(),
		}),
	),
	// Occurrences per bucket of the time range, oldest first.
	histogram: z.array(z.number()),
	// Distinct request paths; `paths` lists only the most frequent.
	pathCount: z.number(),
});

export type ErrorIssueResponse = z.infer<typeof errorIssueSchema>;

/** Occurrences per equal slice of [since, now), oldest first. */
export function issueHistogram(
	timestamps: string[],
	since: Date,
	now: Date,
	buckets = ISSUE_HISTOGRAM_BUCKETS,
): number[] {
	const histogram = Array.from({ length: buckets }, () => 0);
	const span = Math.max(now.getTime() - since.getTime(), 1);
	for (const timestamp of timestamps) {
		const offset = new Date(timestamp).getTime() - since.getTime();
		const index = Math.min(
			buckets - 1,
			Math.max(0, Math.floor((offset / span) * buckets)),
		);
		histogram[index] = (histogram[index] ?? 0) + 1;
	}
	return histogram;
}

/**
 * The project's error-level logs since `since`, grouped into issues.
 *
 * live_log is too large to filter by level across a time range, so this reads
 * only the (deployment, hour) slices the hourly rollup counted errors in, plus
 * the last few minutes it has not caught up with. Each slice is a range on
 * `live_log_deployment_id_timestamp_idx`. Only the start of each message is
 * read: the parser needs no more, and a log can be tens of kilobytes.
 */
export async function readErrorIssues(options: {
	hours: Pick<
		typeof tables.projectAnalyticsHourly.$inferSelect,
		"deploymentId" | "periodStart" | "liveLogErrors"
	>[];
	recentDeploymentIds: string[];
	since: Date;
	now?: Date;
}): Promise<{
	issues: ErrorIssueResponse[];
	pathCount: number;
	truncated: boolean;
}> {
	const { hours, recentDeploymentIds, since } = options;
	const now = options.now ?? new Date();

	const slices = logSlices(
		newestBuckets(
			hours,
			(hour) => hour.liveLogErrors,
			MAX_ERROR_EVENTS,
			MAX_ERROR_BUCKETS,
		),
		recentDeploymentIds,
		now,
	);
	if (slices.length === 0) {
		return { issues: [], pathCount: 0, truncated: false };
	}

	const rows = await db.query.liveLog.findMany({
		columns: {
			id: true,
			timestamp: true,
			deploymentId: true,
			requestUrl: true,
			traceId: true,
			metadata: true,
		},
		extras: {
			text: (table) =>
				sql<string>`left(concat_ws(' ', ${table.message} ->> 'message', ${table.message} ->> 'payload'), ${MAX_PARSED_CHARS})`,
		},
		where: {
			timestamp: { gte: since },
			level: LiveLogLevel.ERROR,
			OR: slices,
			// The dispatcher's summary of each failed request is not an error
			// the app raised, and would take a third of the read limit.
			RAW: (table) =>
				sql`not (${table.metadata} ->> 'source' = 'dispatcher' and ${table.message} ->> 'message' like '[handler] %')`,
		},
		orderBy: { timestamp: "desc", sequence: "desc" },
		limit: MAX_ERROR_EVENTS,
	});

	const groups = groupErrorEvents(
		rows.map(({ text, ...row }) => ({
			...row,
			message: { message: text },
			timestamp: row.timestamp.toISOString(),
		})),
	);

	return {
		issues: groups.issues.map(({ timestamps, ...issue }) => ({
			...issue,
			histogram: issueHistogram(timestamps, since, now),
		})),
		pathCount: groups.pathCount,
		truncated: rows.length === MAX_ERROR_EVENTS,
	};
}
