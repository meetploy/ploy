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

/** `time`, or its full hour in a row that must not tell the exact one. */
export function storedTimeSql(
	projectId: SQL | AnyPgColumn,
	time: SQL | AnyPgColumn,
): SQL<Date> {
	return sql<Date>`case when ${requestLogsOffSql(projectId)}
		then date_trunc('hour', ${time}) else ${time} end`;
}
