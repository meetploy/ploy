import { z } from "zod";

import { db, RequestLogs } from "@meetploy/db";
import {
	REQUEST_FAILURE_CAUSES,
	REQUEST_FAILURE_OUTCOMES,
	requestFailureCause,
	type RequestFailureCause,
} from "@meetploy/shared";

import type { tables } from "@meetploy/db";
import type { CountedHour } from "@meetploy/db/counted-requests";

type FailureHour = Pick<
	typeof tables.projectAnalyticsHourly.$inferSelect,
	| "periodStart"
	| "deploymentId"
	| "totalRequests"
	| "failedRequests"
	| "failedCpuLimit"
	| "failedMemoryLimit"
	| "failedException"
	| "failedTimeout"
	| "failedApplication"
	| "failedPlatform"
> & {
	/** Failures that were only counted; see `limit` and `unknown` below. */
	failedLimit?: number;
	failedUnknown?: number;
};

/** An hour of requests that were only counted. */
export function countedFailureHour(hour: CountedHour) {
	const { limit, exception, application, platform, unknown } = hour.failures;
	return {
		periodStart: hour.periodStart,
		deploymentId: hour.deploymentId,
		totalRequests: hour.requests,
		failedRequests: limit + exception + application + platform + unknown,
		failedCpuLimit: 0,
		failedMemoryLimit: 0,
		failedException: exception,
		failedTimeout: 0,
		failedApplication: application,
		failedPlatform: platform,
		failedLimit: limit,
		failedUnknown: unknown,
		liveLogErrors: 0,
	};
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * How far back the recent failures also read unaggregated request logs. The
 * aggregator trails ingest by its watermark lag plus one run interval, so the
 * hourly buckets do not know about the last couple of minutes yet.
 */
const UNAGGREGATED_WINDOW_MS = 5 * 60 * 1000;

/** Upper bound on the hourly buckets one recent-failures read scans. */
const MAX_FAILURE_BUCKETS = 48;

export const requestFailureCauseSchema = z.enum(REQUEST_FAILURE_CAUSES);

/** Causes that are not known of a request that was only counted. */
const LOGGED_CAUSES = ["cpuLimit", "memoryLimit", "timeout"] as const;

const causeCountsSchema = z.object({
	cpuLimit: z.number().nullable(),
	memoryLimit: z.number().nullable(),
	exception: z.number(),
	timeout: z.number().nullable(),
	application: z.number(),
	platform: z.number(),
	limit: z
		.number()
		.describe(
			"Stopped at the CPU or memory limit, of requests that were only counted",
		),
	unknown: z
		.number()
		.describe("Failed without a known cause, of requests only counted"),
});

export type FailureCauseCounts = z.infer<typeof causeCountsSchema>;

export const requestFailureSummarySchema = z.object({
	totalRequests: z.number(),
	failedRequests: z.number(),
	// Share of requests that failed, 0–1; null without traffic.
	failureRate: z.number().nullable(),
	causes: causeCountsSchema,
});

export type RequestFailureSummary = z.infer<typeof requestFailureSummarySchema>;

export const requestFailureTimeSeriesPointSchema = causeCountsSchema.extend({
	timestamp: z.string(),
	failedRequests: z.number(),
});

export const recentFailureSchema = z.object({
	id: z.string(),
	timestamp: z.string(),
	deploymentId: z.string(),
	method: z.string(),
	path: z.string(),
	statusCode: z.number().nullable(),
	outcome: z.string().nullable(),
	cause: requestFailureCauseSchema,
	// Milliseconds.
	cpuTime: z.number().nullable(),
	wallTime: z.number().nullable(),
	traceId: z.string().nullable(),
});

export type RecentFailure = z.infer<typeof recentFailureSchema>;

const CAUSES = [...REQUEST_FAILURE_CAUSES, "limit", "unknown"] as const;

type KnownCounts = Record<RequestFailureCause | "limit" | "unknown", number>;

function causeCounts(hour: FailureHour): KnownCounts {
	return {
		limit: hour.failedLimit ?? 0,
		unknown: hour.failedUnknown ?? 0,
		cpuLimit: hour.failedCpuLimit,
		memoryLimit: hour.failedMemoryLimit,
		exception: hour.failedException,
		timeout: hour.failedTimeout,
		application: hour.failedApplication,
		platform: hour.failedPlatform,
	};
}

function emptyCauseCounts(): KnownCounts {
	return {
		limit: 0,
		unknown: 0,
		cpuLimit: 0,
		memoryLimit: 0,
		exception: 0,
		timeout: 0,
		application: 0,
		platform: 0,
	};
}

/**
 * Sum hourly buckets into totals per failure cause. With request logs off, the
 * causes the counters do not know are null.
 */
export function summarizeFailureHours(
	hours: FailureHour[],
	requestLogs: RequestLogs = RequestLogs.FULL,
): RequestFailureSummary {
	const causes = emptyCauseCounts();
	let totalRequests = 0;
	let failedRequests = 0;

	for (const hour of hours) {
		totalRequests += hour.totalRequests;
		failedRequests += hour.failedRequests;
		const counts = causeCounts(hour);
		for (const cause of CAUSES) {
			causes[cause] += counts[cause];
		}
	}

	return {
		totalRequests,
		failedRequests,
		failureRate: totalRequests > 0 ? failedRequests / totalRequests : null,
		causes:
			requestLogs === RequestLogs.OFF
				? {
						...causes,
						...Object.fromEntries(LOGGED_CAUSES.map((cause) => [cause, null])),
					}
				: causes,
	};
}

/**
 * Failures per hourly bucket, by cause, filling hours without failures with 0.
 */
export function failureTimeSeries(
	buckets: string[],
	hours: FailureHour[],
	requestLogs: RequestLogs = RequestLogs.FULL,
): z.infer<typeof requestFailureTimeSeriesPointSchema>[] {
	const byHour = new Map<string, FailureHour[]>();
	for (const hour of hours) {
		const key = hour.periodStart.toISOString();
		byHour.set(key, [...(byHour.get(key) ?? []), hour]);
	}

	return buckets.map((timestamp) => {
		const summary = summarizeFailureHours(
			byHour.get(timestamp) ?? [],
			requestLogs,
		);
		return {
			timestamp,
			failedRequests: summary.failedRequests,
			...summary.causes,
		};
	});
}

/**
 * The (deployment, hour) buckets to search for the newest `limit` failures:
 * newest first, until they hold at least `limit` failures.
 */
export function recentFailureBuckets(
	hours: FailureHour[],
	limit: number,
): { deploymentId: string; periodStart: Date }[] {
	return newestBuckets(
		hours,
		(hour) => hour.failedRequests,
		limit,
		MAX_FAILURE_BUCKETS,
	);
}

/**
 * The newest (deployment, hour) buckets with something `count` counts, until
 * they hold at least `limit` of it or `maxBuckets` buckets.
 */
export function newestBuckets<
	T extends { deploymentId: string; periodStart: Date },
>(
	hours: T[],
	count: (hour: T) => number,
	limit: number,
	maxBuckets: number,
): { deploymentId: string; periodStart: Date }[] {
	const withEvents = hours
		.filter((hour) => count(hour) > 0)
		.sort((a, b) => b.periodStart.getTime() - a.periodStart.getTime());

	const buckets: { deploymentId: string; periodStart: Date }[] = [];
	let total = 0;
	for (const hour of withEvents) {
		if (total >= limit || buckets.length >= maxBuckets) {
			break;
		}
		buckets.push({
			deploymentId: hour.deploymentId,
			periodStart: hour.periodStart,
		});
		total += count(hour);
	}
	return buckets;
}

/**
 * Timestamp ranges per deployment to read a log table through its
 * `(deployment_id, timestamp)` index: each hourly bucket, plus the last few
 * minutes of the deployments that served traffic recently, which the hourly
 * rollup has not caught up with yet.
 */
export function logSlices(
	buckets: { deploymentId: string; periodStart: Date }[],
	recentDeploymentIds: string[],
	now: Date,
): { deploymentId: string; timestamp: { gte: Date; lt: Date } }[] {
	return [
		...buckets.map((bucket) => ({
			deploymentId: bucket.deploymentId,
			timestamp: {
				gte: bucket.periodStart,
				lt: new Date(bucket.periodStart.getTime() + HOUR_MS),
			},
		})),
		...recentDeploymentIds.map((deploymentId) => ({
			deploymentId,
			timestamp: {
				gte: new Date(now.getTime() - UNAGGREGATED_WINDOW_MS),
				lt: new Date(now.getTime() + HOUR_MS),
			},
		})),
	];
}

/**
 * The newest failed requests since `since`.
 *
 * request_log is too large to filter by status or outcome across a time range,
 * so this reads only the (deployment, hour) slices the hourly rollup says
 * contain failures, plus the last few minutes the rollup has not caught up
 * with. Every slice is a range on `request_log_deployment_id_timestamp_idx`.
 */
export async function readRecentFailures(options: {
	hours: FailureHour[];
	recentDeploymentIds: string[];
	since: Date;
	limit: number;
	now?: Date;
}): Promise<RecentFailure[]> {
	const { hours, recentDeploymentIds, since, limit } = options;
	const now = options.now ?? new Date();

	const slices = logSlices(
		recentFailureBuckets(hours, limit),
		recentDeploymentIds,
		now,
	);
	if (slices.length === 0) {
		return [];
	}

	const rows = await db.query.requestLog.findMany({
		columns: {
			id: true,
			timestamp: true,
			deploymentId: true,
			method: true,
			path: true,
			statusCode: true,
			outcome: true,
			cpuTime: true,
			wallTime: true,
			traceId: true,
		},
		where: {
			timestamp: { gte: since },
			AND: [
				{ OR: slices },
				{
					OR: [
						{ statusCode: { gte: 500 } },
						{
							outcome: {
								in: Object.values(REQUEST_FAILURE_OUTCOMES).flat(),
							},
						},
					],
				},
			],
		},
		orderBy: { timestamp: "desc" },
		limit,
	});

	return rows.flatMap((row) => {
		const cause = requestFailureCause(row);
		return cause
			? [{ ...row, cause, timestamp: row.timestamp.toISOString() }]
			: [];
	});
}
