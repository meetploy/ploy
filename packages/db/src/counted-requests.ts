import type { db } from "./db.js";
import type { requestCounterHourly } from "./schema.js";

/** Requests of one deployment, hour and kind of call that were only counted. */
export interface CountedHour {
	projectId: string;
	deploymentId: string;
	periodStart: Date;
	requests: number;
	/** Milliseconds. */
	cpuTime: number;
	requestBytes: number;
	responseBytes: number;
	/** Responses per class of their status, such as "2xx", or "other". */
	statusClasses: Record<string, number>;
	failures: {
		/** CPU or memory limit; the counters do not tell which. */
		limit: number;
		exception: number;
		application: number;
		platform: number;
		unknown: number;
	};
}

type Row = typeof requestCounterHourly.$inferSelect;

function countedHour(projectId: string, row: Row): CountedHour {
	return {
		projectId,
		deploymentId: row.deploymentId,
		periodStart: row.periodStart,
		requests: Number(row.requests),
		cpuTime: Number(row.cpuTimeNs) / 1e6,
		requestBytes: Number(row.requestBytes),
		responseBytes: Number(row.responseBytes),
		statusClasses: {
			"1xx": Number(row.informationalResponses),
			"2xx": Number(row.successResponses),
			"3xx": Number(row.redirectResponses),
			"4xx": Number(row.clientErrorResponses),
			"5xx": Number(row.serverErrorResponses),
			other: Number(row.otherResponses),
		},
		failures: {
			limit: Number(row.applicationInputFailures),
			exception: Number(row.applicationExceptionFailures),
			application: Number(row.applicationResponseFailures),
			platform: Number(
				row.platformDependencyFailures + row.platformRuntimeFailures,
			),
			unknown: Number(row.unknownFailures),
		},
	};
}

/**
 * Requests that have no row in `request_log`, from the hour `since` on. They
 * are in no other table, so they can be added to what is read from the logs.
 */
export async function readCountedHours(
	database: Pick<typeof db, "query">,
	projectIds: string[],
	since: Date,
): Promise<CountedHour[]> {
	if (projectIds.length === 0) {
		return [];
	}
	const rows = await database.query.requestCounterHourly.findMany({
		where: {
			periodStart: { gte: since },
			deployment: { projectId: { in: projectIds } },
		},
		with: { deployment: { columns: { projectId: true } } },
		orderBy: { periodStart: "asc" },
	});
	return rows.flatMap(({ deployment, ...row }) =>
		deployment ? [countedHour(deployment.projectId, row)] : [],
	);
}
