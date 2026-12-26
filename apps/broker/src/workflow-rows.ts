import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";

import {
	db,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import {
	fullHourIfSql,
	requestLogsOffSql,
	storedTimeSql,
	timeSql,
} from "@meetploy/db/anonymous-rows";

import type { AnyPgColumn } from "drizzle-orm/pg-core";

/*
 * What the rows of a workflow run tell about time, for a project with request
 * logs off. While the run is going on, they keep what it needs: when it came
 * in until its first dispatch (its place in the line), when it started and was
 * dispatched (its time limits), and when it wakes up. The statement that ends
 * the run rounds all of it to the full hour, in its steps as well.
 */

type ExecutionValues = Partial<typeof tables.workflowExecution.$inferInsert>;

/** The statuses of a run that has not ended. */
export const ONGOING_STATUSES = [
	WorkflowExecutionStatus.PENDING,
	WorkflowExecutionStatus.RUNNING,
];

export function executionRequestLogsOff(): SQL<boolean> {
	return requestLogsOffSql(tables.workflowExecution.sourceProjectId);
}

/** The time of an update, in place of the column's default. */
export function executionUpdatedAt() {
	const { sourceProjectId, updatedAt } = tables.workflowExecution;
	return storedTimeSql(sourceProjectId, timeSql(new Date(), updatedAt));
}

/** The columns a failed execution is logged with. */
export function workflowFailureColumns() {
	const { workflowExecution } = tables;
	return {
		id: workflowExecution.id,
		workflowId: workflowExecution.workflowId,
		workflowName: workflowExecution.workflowName,
		sourceProjectId: workflowExecution.sourceProjectId,
		traceId: workflowExecution.traceId,
	};
}

const SLEEP_STEP = /^__sleep_\d+$/;

export function isSleepStep(stepName: string): boolean {
	return SLEEP_STEP.test(stepName);
}

/**
 * The output of a step. A sleep has recorded there when it ends, which is
 * rounded down, so that it stays over.
 */
function roundedStepOutput(): SQL {
	const { output, stepName } = tables.workflowStepExecution;
	const resumeAt = sql`${output} #> '{output,resumeAt}'`;
	return sql`case
		when ${stepName} ~ ${SLEEP_STEP.source} and jsonb_typeof(${resumeAt}) = 'number'
		then jsonb_set(${output}, '{output,resumeAt}',
			to_jsonb(floor((${resumeAt})::numeric / 3600000) * 3600000))
		else ${output} end`;
}

/**
 * Ends the ongoing executions that meet `condition`, or, without a status in
 * `values`, drops the exact times of ones that nothing works on any more.
 */
export async function settleExecutions(
	values: ExecutionValues,
	condition: SQL | undefined,
) {
	const execution = tables.workflowExecution;
	const step = tables.workflowStepExecution;
	const stored = (
		name: "createdAt" | "startedAt" | "completedAt",
		time = values[name],
	) =>
		storedTimeSql(
			execution.sourceProjectId,
			time ? timeSql(time, execution[name]) : execution[name],
		);
	const unlessOff = (column: AnyPgColumn) =>
		sql`case when ${executionRequestLogsOff()} then null else ${column} end`;
	const settled = db.$with("settled").as(
		db
			.update(execution)
			.set({
				...values,
				createdAt: stored("createdAt"),
				updatedAt: executionUpdatedAt(),
				startedAt: stored("startedAt"),
				completedAt: stored("completedAt"),
				traceId: unlessOff(execution.traceId),
				resumeAt: unlessOff(execution.resumeAt),
				dispatchedAt: unlessOff(execution.dispatchedAt),
			})
			.where(and(condition, inArray(execution.status, ONGOING_STATUSES)))
			.returning({
				...workflowFailureColumns(),
				requestLogsOff: executionRequestLogsOff().as("request_logs_off"),
			}),
	);
	const steps = db.$with("steps").as(
		db
			.update(step)
			.set({
				createdAt: sql`date_trunc('hour', ${step.createdAt})`,
				output: roundedStepOutput(),
			})
			.from(settled)
			.where(
				and(
					eq(step.workflowExecutionId, settled.id),
					eq(settled.requestLogsOff, true),
				),
			)
			.returning({ id: step.id }),
	);
	return await db.with(settled, steps).select().from(settled);
}

/** When a step started, once it does not run any more. */
export function endedStepCreatedAt(): SQL<Date> {
	const { workflowExecutionId, createdAt } = tables.workflowStepExecution;
	return fullHourIfSql(
		requestLogsOffSql(
			sql`(select execution.source_project_id from workflow_execution execution
				where execution.id = ${workflowExecutionId})`,
		),
		createdAt,
	);
}

/**
 * A completed step is final: an earlier invocation of the same execution that
 * is still running must neither undo it nor replace its output.
 */
export function unfinishedStep(idempotencyKey: string) {
	const { workflowStepExecution } = tables;
	return and(
		eq(workflowStepExecution.idempotencyKey, idempotencyKey),
		ne(workflowStepExecution.status, WorkflowStepExecutionStatus.COMPLETED),
	);
}

type Database = Pick<typeof db, "update">;

/**
 * Rounds the recorded end of the sleeps of an execution that are over, or of
 * all of them once the execution has ended. For request logs that are off.
 */
export async function roundEndedSleeps(
	executionId: string,
	database: Database = db,
): Promise<void> {
	const step = tables.workflowStepExecution;
	await database
		.update(step)
		.set({ output: roundedStepOutput() })
		.where(
			and(
				eq(step.workflowExecutionId, executionId),
				sql`${step.stepName} ~ ${SLEEP_STEP.source}`,
				sql`exists (
					select 1 from workflow_execution execution
					where execution.id = ${step.workflowExecutionId}
						and ${requestLogsOffSql(sql`execution.source_project_id`)}
						and (
							execution.status not in (${sql.join(
								ONGOING_STATUSES.map((status) => sql`${status}`),
								sql`, `,
							)})
							or case when jsonb_typeof(${step.output} #> '{output,resumeAt}') = 'number'
								then (${step.output} #> '{output,resumeAt}')::numeric
									<= extract(epoch from now()) * 1000 end
						)
				)`,
			),
		);
}
