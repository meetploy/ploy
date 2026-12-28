import type { db } from "./db.js";

/**
 * Hours of requests that were only counted, because request logs were off.
 * They have no row in `request_log` and so none in the tables made from it,
 * which means they can be added to what is read from those.
 */
export async function readCountedHours(
	database: Pick<typeof db, "query">,
	projectIds: string[],
	since: Date,
) {
	const rows = await database.query.requestCounterHourly.findMany({
		where: {
			periodStart: { gte: since },
			deployment: { projectId: { in: projectIds } },
		},
		with: { deployment: { columns: { projectId: true } } },
		orderBy: { periodStart: "asc" },
	});
	return rows.map((row) => ({
		projectId: row.deployment?.projectId ?? "",
		deploymentId: row.deploymentId,
		periodStart: row.periodStart,
		requests: Number(row.requests),
		cpuTimeMs: Number(row.cpuTimeNs) / 1e6,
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
	}));
}

export type CountedHour = Awaited<ReturnType<typeof readCountedHours>>[number];
