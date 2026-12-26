import { and, eq, inArray, sql } from "drizzle-orm";

import {
	db,
	MessageStatus,
	tables,
	WorkflowExecutionStatus,
} from "@meetploy/db";
import { recordPlatformOperation } from "@meetploy/instrumentation";
import { recordProjectFailure } from "@meetploy/tools";

import { storedTimeSql } from "./anonymous-rows.js";

/** The columns a failed execution is logged with. */
export function workflowFailureColumns() {
	return {
		id: tables.workflowExecution.id,
		workflowId: tables.workflowExecution.workflowId,
		workflowName: tables.workflowExecution.workflowName,
		sourceProjectId: tables.workflowExecution.sourceProjectId,
		traceId: tables.workflowExecution.traceId,
	};
}

/**
 * Counts executions this caller moved to FAILED and logs each for its
 * project, where error alerts pick it up.
 */
export async function recordWorkflowFailures(
	executions: {
		id: string;
		workflowId: string;
		workflowName: string;
		sourceProjectId: string | null;
		traceId: string | null;
	}[],
	error: string,
): Promise<void> {
	for (const execution of executions) {
		recordPlatformOperation("workflow", "failure");
		if (!execution.sourceProjectId) {
			continue;
		}
		await recordProjectFailure({
			projectId: execution.sourceProjectId,
			source: "workflow",
			type: "WorkflowExecutionError",
			subject: execution.workflowName,
			summary: `Workflow ${execution.workflowName} failed`,
			error,
			requestUrl: `/_ploy/workflow/${encodeURIComponent(execution.workflowName)}`,
			traceId: execution.traceId ?? execution.id,
			metadata: { workflowId: execution.workflowId },
			runMetadata: { workflowExecutionId: execution.id },
		});
	}
}

/** Only the caller that wins a nonterminal transition records its outcome. */
export async function recordWorkflowOutcome(
	id: string,
	outcome: "success" | "failure",
	values: Partial<typeof tables.workflowExecution.$inferInsert>,
): Promise<void> {
	const changed = await db
		.update(tables.workflowExecution)
		.set({
			...values,
			status:
				outcome === "success"
					? WorkflowExecutionStatus.COMPLETED
					: WorkflowExecutionStatus.FAILED,
			completedAt: new Date(),
		})
		.where(
			and(
				eq(tables.workflowExecution.id, id),
				inArray(tables.workflowExecution.status, [
					WorkflowExecutionStatus.PENDING,
					WorkflowExecutionStatus.RUNNING,
				]),
			),
		)
		.returning(workflowFailureColumns());
	if (outcome === "failure") {
		await recordWorkflowFailures(changed, values.errorMessage ?? "");
		return;
	}
	for (let i = 0; i < changed.length; i++) {
		recordPlatformOperation("workflow", outcome);
	}
}

/**
 * The times of a message that is no longer being delivered. With request logs
 * off they are full hours, except when the next attempt is due.
 */
function settledQueueTimes(
	values: Partial<typeof tables.queueMessage.$inferInsert>,
) {
	const { queueMessage } = tables;
	const stored = (
		name:
			| "createdAt"
			| "updatedAt"
			| "visibleAt"
			| "acknowledgedAt"
			| "deadLetteredAt",
		time = values[name],
	) =>
		storedTimeSql(
			queueMessage.sourceProjectId,
			time
				? sql`${sql.param(time, queueMessage[name])}::timestamp`
				: queueMessage[name],
		);
	return {
		createdAt: stored("createdAt"),
		updatedAt: stored("updatedAt", new Date()),
		visibleAt:
			values.status === MessageStatus.PENDING
				? values.visibleAt
				: stored("visibleAt"),
		acknowledgedAt: stored("acknowledgedAt"),
		deadLetteredAt: stored("deadLetteredAt"),
	};
}

/** Retry errors count as attempts, never as final queue failures. */
export async function recordQueueOutcome(
	id: string,
	outcome: "success" | "failure",
	values: Partial<typeof tables.queueMessage.$inferInsert>,
	attempt?: number,
): Promise<void> {
	const changed = await db
		.update(tables.queueMessage)
		.set({ ...values, ...settledQueueTimes(values) })
		.where(
			and(
				eq(tables.queueMessage.id, id),
				eq(tables.queueMessage.status, MessageStatus.PROCESSING),
				attempt === undefined
					? undefined
					: eq(tables.queueMessage.attempt, attempt),
			),
		)
		.returning({
			id: tables.queueMessage.id,
			queueId: tables.queueMessage.queueId,
			sourceProjectId: tables.queueMessage.sourceProjectId,
			attempt: tables.queueMessage.attempt,
		});
	for (const message of changed) {
		recordPlatformOperation("queue_attempt", outcome);
		if (
			values.status === MessageStatus.ACKNOWLEDGED ||
			values.status === MessageStatus.DEAD_LETTER
		) {
			recordPlatformOperation("queue", outcome);
		}
		if (values.status === MessageStatus.DEAD_LETTER) {
			await recordDeadLetter(message, values.lastError ?? "");
		}
	}
}

/** A message given up on is lost work, so it is logged for the project. */
async function recordDeadLetter(
	message: {
		id: string;
		queueId: string;
		sourceProjectId: string | null;
		attempt: number;
	},
	error: string,
): Promise<void> {
	if (!message.sourceProjectId) {
		return;
	}
	const queue = await db.query.queue.findFirst({
		where: { id: message.queueId },
		columns: { name: true },
	});
	const name = queue?.name ?? message.queueId;
	await recordProjectFailure({
		projectId: message.sourceProjectId,
		source: "queue",
		type: "QueueDeadLetterError",
		subject: name,
		summary: `Queue ${name} dead-lettered a message after ${String(message.attempt)} attempts`,
		error,
		requestUrl: `/_ploy/queue/${encodeURIComponent(name)}`,
		traceId: message.id,
		metadata: { queueId: message.queueId },
		runMetadata: { queueMessageId: message.id },
	});
}
