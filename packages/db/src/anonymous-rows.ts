import { sql, type Column, type SQL } from "drizzle-orm";

import { RequestLogs } from "./schema.js";

import type { AnyPgColumn } from "drizzle-orm/pg-core";

type ProjectId = string | SQL | AnyPgColumn;

/**
 * SQL predicate that is true if a row of this project must not tell the time
 * of a request: its request logs are off, or the project is gone and nobody
 * can say. A row without a project belongs to nobody and stays as it is.
 *
 * Built per call, so that no query part is shared between statements.
 */
export function requestLogsOffSql(projectId: ProjectId): SQL<boolean> {
	const id =
		typeof projectId === "string" ? sql`${projectId}::text` : projectId;
	return sql<boolean>`(
		${id} is not null
		and not exists (
			select 1 from project full_project
			where full_project.id = ${id}
				and full_project.request_logs = ${RequestLogs.FULL}
		)
	)`;
}

/** The same for a project that was read, or was not found. */
export function projectLogsOff(
	project: { requestLogs: RequestLogs } | null | undefined,
): boolean {
	return project?.requestLogs !== RequestLogs.FULL;
}

/** The same for a row that was read with its project. */
export function requestLogsOff(row: {
	sourceProjectId: string | null;
	sourceProject: { requestLogs: RequestLogs } | null;
}): boolean {
	return row.sourceProjectId !== null && projectLogsOff(row.sourceProject);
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
	projectId: ProjectId,
	time: SQL | AnyPgColumn,
): SQL<Date> {
	return fullHourIfSql(requestLogsOffSql(projectId), time);
}

/** SQL predicate for a stored time that tells no more than the hour. */
export function isFullHourSql(time: SQL | Column): SQL<boolean> {
	return sql<boolean>`${time} = date_trunc('hour', ${time})`;
}

/**
 * SQL predicate for a row whose project may be deleted while the row stays:
 * its request logs are off now, or the row was created under a full hour.
 */
export function anonymousRowSql(row: {
	projectId: AnyPgColumn;
	createdAt: AnyPgColumn;
}): SQL<boolean> {
	return sql<boolean>`(
		${isFullHourSql(row.createdAt)}
		or ${requestLogsOffSql(row.projectId)}
	)`;
}

/** `updated_at` of such a row, for an update that happens now. */
export function updatedNowSql(row: {
	projectId: AnyPgColumn;
	createdAt: AnyPgColumn;
	updatedAt: AnyPgColumn;
}): SQL<Date> {
	return fullHourIfSql(
		anonymousRowSql(row),
		timeSql(new Date(), row.updatedAt),
	);
}

/** The latest moment a time can stand for: a full hour may be any time in it. */
export function latestTimeSql(time: SQL | AnyPgColumn): SQL<Date> {
	return sql<Date>`case when ${isFullHourSql(time)}
		then ${time} + interval '1 hour' else ${time} end`;
}

/** A time as it would be written to the column. */
export function timeSql(time: Date, column: AnyPgColumn): SQL {
	return sql`${sql.param(time, column)}::timestamp`;
}

const SLEEP_STEP = /^__sleep_\d+$/;

/** Whether a step of a workflow is a `step.sleep()`. */
export function isSleepStep(stepName: string): boolean {
	return SLEEP_STEP.test(stepName);
}

export function isSleepStepSql(stepName: AnyPgColumn): SQL<boolean> {
	return sql<boolean>`${stepName} ~ ${SLEEP_STEP.source}`;
}

/**
 * The output of a step. A sleep has recorded there when it ends, which is
 * rounded down, so that it stays over.
 */
export function roundedStepOutputSql({
	output,
	stepName,
}: {
	output: AnyPgColumn;
	stepName: AnyPgColumn;
}): SQL {
	const resumeAt = sql`${output} #> '{output,resumeAt}'`;
	return sql`case
		when ${isSleepStepSql(stepName)} and jsonb_typeof(${resumeAt}) = 'number'
		then jsonb_set(${output}, '{output,resumeAt}',
			to_jsonb(floor((${resumeAt})::numeric / 3600000) * 3600000))
		else ${output} end`;
}
