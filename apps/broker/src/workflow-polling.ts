import { eq } from "drizzle-orm";

import { db, tables, WorkflowExecutionStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const WORKFLOW_POLL_INTERVAL =
	Number(process.env.WORKFLOW_POLL_INTERVAL) || 1000;

async function processWorkflowExecution(
	execution: typeof tables.workflowExecution.$inferSelect,
): Promise<void> {
	if (!execution.deploymentHost) {
		logger.warn("Workflow execution missing deploymentHost, skipping", {
			executionId: execution.id,
		});
		// Mark as failed since we can't execute it
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: "Missing deployment host",
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));
		return;
	}

	try {
		// Mark as running
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				startedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));

		// Call the handler to execute the workflow
		// Note: We use X-Ploy-Host instead of Host header because Node.js fetch
		// may not allow setting the Host header directly
		const response = await fetch(`${HANDLER_URL}/_ploy/workflow/execute`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Workflow-Execute": execution.id,
				"X-Ploy-Workflow-Name": execution.workflowName,
				"X-Ploy-Host": execution.deploymentHost,
			},
			body: JSON.stringify({ input: execution.input }),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Handler returned ${response.status}: ${errorText}`);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Workflow execution failed");
		}

		logger.info("Workflow execution completed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
		});
	} catch (error) {
		logger.error("Workflow execution error", {
			executionId: execution.id,
			error: error instanceof Error ? error.message : String(error),
		});
		// The workflow runtime should have already marked it as failed
		// But let's ensure it's marked if there was a network error
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: error instanceof Error ? error.message : String(error),
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));
	}
}

async function pollWorkflowExecutions(): Promise<void> {
	try {
		// Find pending workflow executions
		const pendingExecutions = await db.query.workflowExecution.findMany({
			where: { status: WorkflowExecutionStatus.PENDING },
			limit: 10,
			orderBy: (t, { asc }) => asc(t.createdAt),
		});

		for (const execution of pendingExecutions) {
			// Process each execution (don't await to allow parallel processing)
			processWorkflowExecution(execution).catch((error) => {
				logger.error("Unexpected error processing workflow", {
					executionId: execution.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
	} catch (error) {
		logger.error("Error polling workflow executions", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

export function startWorkflowPolling(): void {
	setInterval(pollWorkflowExecutions, WORKFLOW_POLL_INTERVAL);
	logger.info("Workflow polling started", {
		intervalMs: WORKFLOW_POLL_INTERVAL,
	});
}
