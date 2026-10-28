import { z } from "zod";

import { db, LiveLogLevel } from "@meetploy/db";
import { groupErrorEvents } from "@meetploy/shared";

/**
 * Error-level logs one issues read groups at most, newest first. Grouping
 * happens on read, so this bounds the work for a project that logs errors in
 * a loop; the response says when the window was cut short.
 */
export const MAX_ERROR_EVENTS = 5000;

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

/** The project's error-level logs since `since`, grouped into issues. */
export async function readErrorIssues(options: {
	projectId: string;
	since: Date;
	now?: Date;
}): Promise<{ issues: ErrorIssueResponse[]; truncated: boolean }> {
	const { projectId, since } = options;
	const now = options.now ?? new Date();

	const deployments = await db.query.deployment.findMany({
		columns: { id: true },
		where: { projectId },
	});
	if (deployments.length === 0) {
		return { issues: [], truncated: false };
	}

	const rows = await db.query.liveLog.findMany({
		columns: {
			id: true,
			timestamp: true,
			deploymentId: true,
			requestUrl: true,
			traceId: true,
			message: true,
			metadata: true,
		},
		where: {
			deploymentId: { in: deployments.map((deployment) => deployment.id) },
			level: LiveLogLevel.ERROR,
			timestamp: { gte: since },
		},
		orderBy: { timestamp: "desc" },
		limit: MAX_ERROR_EVENTS,
	});

	const issues = groupErrorEvents(
		rows.map((row) => ({ ...row, timestamp: row.timestamp.toISOString() })),
	).map(({ timestamps, ...issue }) => ({
		...issue,
		histogram: issueHistogram(timestamps, since, now),
	}));

	return { issues, truncated: rows.length === MAX_ERROR_EVENTS };
}
