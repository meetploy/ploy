import { sql, type SQL } from "drizzle-orm";

import { RequestLogs } from "@meetploy/db";

import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * SQL predicate that is true if a row of this project must not tell the time
 * of a request: its request logs are off, or the project is gone and nobody
 * can say. A row without a project belongs to nobody and stays as it is.
 *
 * Built per call, like `activeScopeSql`.
 */
export function requestLogsOffSql(projectId: SQL | AnyPgColumn): SQL<boolean> {
	return sql<boolean>`(
		${projectId} is not null
		and not exists (
			select 1 from project full_project
			where full_project.id = ${projectId}
				and full_project.request_logs = ${RequestLogs.FULL}
		)
	)`;
}

/** The same for a row that was read with its project. */
export function requestLogsOff(row: {
	sourceProjectId: string | null;
	sourceProject: { requestLogs: RequestLogs } | null;
}): boolean {
	return (
		row.sourceProjectId !== null &&
		row.sourceProject?.requestLogs !== RequestLogs.FULL
	);
}

/** `time`, or its full hour if the row must not tell the exact one. */
export function fullHourIfSql(
	anonymous: SQL,
	time: SQL | AnyPgColumn,
): SQL<Date> {
	return sql<Date>`case when ${anonymous}
		then date_trunc('hour', ${time}) else ${time} end`;
}

/** `time`, or its full hour in a row of a project with request logs off. */
export function storedTimeSql(
	projectId: SQL | AnyPgColumn,
	time: SQL | AnyPgColumn,
): SQL<Date> {
	return fullHourIfSql(requestLogsOffSql(projectId), time);
}

/** A time as it would be written to the column. */
export function timeSql(time: Date, column: AnyPgColumn): SQL {
	return sql`${sql.param(time, column)}::timestamp`;
}
