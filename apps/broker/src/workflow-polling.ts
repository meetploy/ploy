import { eq, and } from "drizzle-orm";

import {
	db,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const WORKFLOW_POLL_INTERVAL =
	Number(process.env.WORKFLOW_POLL_INTERVAL) || 1000;
// Internal stall timeout — emergency fallback for when a worker is killed unexpectedly.
// This is NOT user-configurable; it should be much higher than any user workflow timeout.
const WORKFLOW_STALL_TIMEOUT_MS =
	Number(process.env.WORKFLOW_STALL_TIMEOUT_MS) || 100 * 60 * 1000; // 100 minutes

// Track in-flight executions for graceful shutdown
const inFlightExecutions = new Set<string>();
let isShuttingDown = false;

async function processWorkflowExecution(
	execution: typeof tables.workflowExecution.$inferSelect,
): Promise<void> {
	inFlightExecutions.add(execution.id);

	try {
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
	} finally {
		inFlightExecutions.delete(execution.id);
	}
}

async function recoverStalledWorkflows(): Promise<void> {
	const stallThreshold = new Date(Date.now() - WORKFLOW_STALL_TIMEOUT_MS);

	try {
		// Find RUNNING workflows whose startedAt is older than the stall threshold
		const stalledExecutions = await db.query.workflowExecution.findMany({
			where: {
				status: WorkflowExecutionStatus.RUNNING,
				startedAt: { lt: stallThreshold },
			},
			limit: 10,
			orderBy: (t, { asc }) => asc(t.startedAt),
		});

		for (const execution of stalledExecutions) {
			logger.info("Recovering stalled workflow execution", {
				executionId: execution.id,
				workflowName: execution.workflowName,
				startedAt: execution.startedAt,
			});

			// Perform step and execution resets atomically
			await db.transaction(async (tx) => {
				// Reset any RUNNING steps back to PENDING so they can re-execute
				await tx
					.update(tables.workflowStepExecution)
					.set({
						status: WorkflowStepExecutionStatus.PENDING,
						errorMessage: null,
					})
					.where(
						and(
							eq(
								tables.workflowStepExecution.workflowExecutionId,
								execution.id,
							),
							eq(
								tables.workflowStepExecution.status,
								WorkflowStepExecutionStatus.RUNNING,
							),
						),
					);

				// Reset the execution to PENDING so the poller picks it up,
				// but only if it is still RUNNING to avoid clobbering a
				// concurrently completed or failed execution.
				await tx
					.update(tables.workflowExecution)
					.set({
						status: WorkflowExecutionStatus.PENDING,
						startedAt: null,
					})
					.where(
						and(
							eq(tables.workflowExecution.id, execution.id),
							eq(
								tables.workflowExecution.status,
								WorkflowExecutionStatus.RUNNING,
							),
						),
					);
			});
		}
	} catch (error) {
		logger.error("Error recovering stalled workflows", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

async function pollWorkflowExecutions(): Promise<void> {
	// Stop polling during shutdown
	if (isShuttingDown) {
		return;
	}

	try {
		// Recover stalled workflows first
		await recoverStalledWorkflows();

		// Find pending workflow executions
		const pendingExecutions = await db.query.workflowExecution.findMany({
			where: { status: WorkflowExecutionStatus.PENDING },
			limit: 10,
			orderBy: (t, { asc }) => asc(t.createdAt),
		});

		for (const execution of pendingExecutions) {
			// Don't start new executions during shutdown
			if (isShuttingDown) {
				break;
			}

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

async function markInFlightStepsAsPending(): Promise<void> {
	if (inFlightExecutions.size === 0) {
		return;
	}

	logger.info("Marking in-flight workflow steps as pending for graceful shutdown", {
		executionCount: inFlightExecutions.size,
	});

	for (const executionId of inFlightExecutions) {
		try {
			await db.transaction(async (tx) => {
				// Reset any RUNNING steps back to PENDING
				await tx
					.update(tables.workflowStepExecution)
					.set({
						status: WorkflowStepExecutionStatus.PENDING,
						errorMessage: null,
					})
					.where(
						and(
							eq(tables.workflowStepExecution.workflowExecutionId, executionId),
							eq(
								tables.workflowStepExecution.status,
								WorkflowStepExecutionStatus.RUNNING,
							),
						),
					);

				// Reset execution to PENDING so another worker can pick it up
				await tx
					.update(tables.workflowExecution)
					.set({
						status: WorkflowExecutionStatus.PENDING,
						startedAt: null,
					})
					.where(
						and(
							eq(tables.workflowExecution.id, executionId),
							eq(
								tables.workflowExecution.status,
								WorkflowExecutionStatus.RUNNING,
							),
						),
					);
			});
		} catch (error) {
			logger.error("Failed to mark in-flight execution as pending", {
				executionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

export function startWorkflowPolling(): () => Promise<void> {
	const intervalId = setInterval(pollWorkflowExecutions, WORKFLOW_POLL_INTERVAL);
	logger.info("Workflow polling started", {
		intervalMs: WORKFLOW_POLL_INTERVAL,
	});

	// Return cleanup function for graceful shutdown
	return async () => {
		isShuttingDown = true;
		clearInterval(intervalId);

		logger.info("Workflow polling stopped, waiting for in-flight executions", {
			inFlightCount: inFlightExecutions.size,
		});

		// Wait for in-flight executions to finish (max 30s)
		const shutdownTimeout = 30000;
		const startTime = Date.now();

		while (inFlightExecutions.size > 0 && Date.now() - startTime < shutdownTimeout) {
			await new Promise((resolve) => {
				setTimeout(resolve, 100);
			});
		}

		// Mark any remaining in-flight steps as PENDING so another worker picks them up
		await markInFlightStepsAsPending();

		logger.info("Workflow polling cleanup complete");
	};
}
