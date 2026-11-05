import { and, eq, inArray } from "drizzle-orm";

import {
	db,
	MessageStatus,
	tables,
	WorkflowExecutionStatus,
} from "@meetploy/db";
import { recordPlatformOperation } from "@meetploy/instrumentation";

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
		.returning({ id: tables.workflowExecution.id });
	for (let i = 0; i < changed.length; i++) {
		recordPlatformOperation("workflow", outcome);
	}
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
		.set(values)
		.where(
			and(
				eq(tables.queueMessage.id, id),
				eq(tables.queueMessage.status, MessageStatus.PROCESSING),
				attempt === undefined
					? undefined
					: eq(tables.queueMessage.attempt, attempt),
			),
		)
		.returning({ id: tables.queueMessage.id });
	for (let i = 0; i < changed.length; i++) {
		recordPlatformOperation("queue_attempt", outcome);
		if (
			values.status === MessageStatus.ACKNOWLEDGED ||
			values.status === MessageStatus.DEAD_LETTER
		) {
			recordPlatformOperation("queue", outcome);
		}
	}
}
