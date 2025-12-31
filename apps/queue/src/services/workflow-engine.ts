import {
	db,
	eq,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@ploy/db";
import { logger } from "@ploy/logger";

const POLL_INTERVAL_MS = 1000;
const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8787";

interface WorkflowStepResult {
	completed: boolean;
	output?: unknown;
	stepResult?: unknown;
	stepName?: string;
	stepNames?: string[];
}

export class WorkflowEngine {
	private isRunning = false;
	private shouldStop = false;
	private processingPromise: Promise<void> | null = null;

	public async start(): Promise<void> {
		if (this.isRunning) {
			logger.warn("Workflow engine already running");
			return;
		}

		this.isRunning = true;
		this.shouldStop = false;

		logger.info("Starting workflow engine", {
			pollInterval: POLL_INTERVAL_MS,
		});

		this.processingPromise = this.processLoop();
	}

	public async stop(): Promise<void> {
		if (!this.isRunning) {
			return;
		}

		logger.info("Stopping workflow engine");
		this.shouldStop = true;

		if (this.processingPromise) {
			const timeout = new Promise<void>((resolve) => {
				setTimeout(resolve, 15000);
			});
			await Promise.race([this.processingPromise, timeout]);
		}

		this.isRunning = false;
		logger.info("Workflow engine stopped");
	}

	private async processLoop(): Promise<void> {
		while (!this.shouldStop) {
			try {
				await this.processPendingExecutions();
			} catch (error) {
				logger.error(
					"Error in workflow engine loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				await this.sleep(5000);
			}

			await this.sleep(POLL_INTERVAL_MS);
		}
	}

	private async processPendingExecutions(): Promise<void> {
		// Find executions that need processing
		const executions = await db.query.workflowExecution.findMany({
			where: {
				status: {
					in: [
						WorkflowExecutionStatus.PENDING,
						WorkflowExecutionStatus.RUNNING,
					],
				},
			},
			limit: 10,
			orderBy: (t, { asc }) => [asc(t.createdAt)],
		});

		for (const execution of executions) {
			if (this.shouldStop) {
				break;
			}

			await this.processExecution(execution);
		}
	}

	private async processExecution(
		execution: typeof tables.workflowExecution.$inferSelect,
	): Promise<void> {
		// If pending, mark as running
		if (execution.status === WorkflowExecutionStatus.PENDING) {
			await db
				.update(tables.workflowExecution)
				.set({
					status: WorkflowExecutionStatus.RUNNING,
					startedAt: new Date(),
				})
				.where(eq(tables.workflowExecution.id, execution.id));

			logger.info("Workflow execution started", {
				executionId: execution.id,
				workflowName: execution.workflowName,
			});
		}

		// Run the next step
		await this.executeNextStep(execution);
	}

	private async executeNextStep(
		execution: typeof tables.workflowExecution.$inferSelect,
	): Promise<void> {
		const startTime = Date.now();
		const currentStepIndex = execution.currentStepIndex;

		// Get all completed steps
		const completedStepExecutions =
			await db.query.workflowStepExecution.findMany({
				where: {
					workflowExecutionId: { eq: execution.id },
					status: { eq: WorkflowStepExecutionStatus.COMPLETED },
				},
				orderBy: (t, { asc }) => [asc(t.stepIndex)],
			});

		// Build map of completed step outputs
		const completedSteps: Record<number, unknown> = {};
		for (const stepExec of completedStepExecutions) {
			completedSteps[stepExec.stepIndex] = stepExec.output;
		}

		// Get the project's latest deployment
		const project = await db.query.project.findFirst({
			where: {
				id: { eq: execution.projectId },
			},
		});

		if (!project || !project.latestDeploymentId) {
			await this.failExecution(execution, "Project or deployment not found");
			return;
		}

		logger.info("Executing workflow step", {
			executionId: execution.id,
			workflowName: execution.workflowName,
			targetStepIndex: currentStepIndex,
			completedStepCount: Object.keys(completedSteps).length,
		});

		try {
			// Call the handler's runWorkflowStep method
			const response = await fetch(`${HANDLER_URL}/internal/workflow-step`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Project-Id": execution.projectId,
					"X-Ploy-Deployment-Id": project.latestDeploymentId,
				},
				body: JSON.stringify({
					executionId: execution.id,
					workflowName: execution.workflowName,
					input: execution.input,
					completedSteps,
					targetStepIndex: currentStepIndex,
				}),
			});

			const durationMs = Date.now() - startTime;

			if (!response.ok) {
				const errorText = await response.text();
				throw new Error(`Handler returned ${response.status}: ${errorText}`);
			}

			const result = (await response.json()) as WorkflowStepResult;

			// Update step order if we learned about new steps
			if (result.stepNames && result.stepNames.length > 0) {
				const currentStepOrder = (execution.stepOrder as string[]) || [];
				if (result.stepNames.length > currentStepOrder.length) {
					await db
						.update(tables.workflowExecution)
						.set({ stepOrder: result.stepNames })
						.where(eq(tables.workflowExecution.id, execution.id));
				}
			}

			if (result.completed) {
				// Workflow completed successfully
				await this.completeExecution(execution, result.output);
			} else if (result.stepResult !== undefined && result.stepName) {
				// Step executed, save the result and move to next step
				await this.recordStepCompletion(
					execution,
					currentStepIndex,
					result.stepName,
					execution.input,
					result.stepResult,
					durationMs,
				);

				// Move to next step
				await db
					.update(tables.workflowExecution)
					.set({
						currentStepIndex: currentStepIndex + 1,
					})
					.where(eq(tables.workflowExecution.id, execution.id));

				logger.info("Workflow step completed", {
					executionId: execution.id,
					stepName: result.stepName,
					stepIndex: currentStepIndex,
					durationMs,
				});
			}
		} catch (error) {
			const durationMs = Date.now() - startTime;
			const errorMessage =
				error instanceof Error ? error.message : String(error);

			// Record step failure
			const stepOrder = (execution.stepOrder as string[]) || [];
			const stepName =
				stepOrder.length > currentStepIndex
					? stepOrder[currentStepIndex]
					: `step_${currentStepIndex}`;

			await this.recordStepFailure(
				execution,
				currentStepIndex,
				stepName,
				execution.input,
				errorMessage,
				durationMs,
			);

			// Fail the execution
			await this.failExecution(execution, errorMessage);
		}
	}

	private async recordStepCompletion(
		execution: typeof tables.workflowExecution.$inferSelect,
		stepIndex: number,
		stepName: string,
		input: unknown,
		output: unknown,
		durationMs: number,
	): Promise<void> {
		const idempotencyKey = `${execution.id}:${stepIndex}`;

		// Check if step already exists
		const existing = await db.query.workflowStepExecution.findFirst({
			where: { idempotencyKey: { eq: idempotencyKey } },
		});

		if (existing) {
			// Update existing step
			await db
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.COMPLETED,
					output,
					durationMs,
					completedAt: new Date(),
				})
				.where(eq(tables.workflowStepExecution.id, existing.id));
		} else {
			// Create new step record
			await db.insert(tables.workflowStepExecution).values({
				workflowExecutionId: execution.id,
				stepName,
				stepIndex,
				status: WorkflowStepExecutionStatus.COMPLETED,
				input,
				output,
				idempotencyKey,
				durationMs,
				startedAt: new Date(Date.now() - durationMs),
				completedAt: new Date(),
			});
		}
	}

	private async recordStepFailure(
		execution: typeof tables.workflowExecution.$inferSelect,
		stepIndex: number,
		stepName: string,
		input: unknown,
		errorMessage: string,
		durationMs: number,
	): Promise<void> {
		const idempotencyKey = `${execution.id}:${stepIndex}`;

		// Check if step already exists
		const existing = await db.query.workflowStepExecution.findFirst({
			where: { idempotencyKey: { eq: idempotencyKey } },
		});

		if (existing) {
			// Update existing step
			await db
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.FAILED,
					errorMessage,
					durationMs,
					completedAt: new Date(),
				})
				.where(eq(tables.workflowStepExecution.id, existing.id));
		} else {
			// Create new step record
			await db.insert(tables.workflowStepExecution).values({
				workflowExecutionId: execution.id,
				stepName,
				stepIndex,
				status: WorkflowStepExecutionStatus.FAILED,
				input,
				errorMessage,
				idempotencyKey,
				durationMs,
				startedAt: new Date(Date.now() - durationMs),
				completedAt: new Date(),
			});
		}
	}

	private async completeExecution(
		execution: typeof tables.workflowExecution.$inferSelect,
		output: unknown,
	): Promise<void> {
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.COMPLETED,
				output,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));

		logger.info("Workflow execution completed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
		});
	}

	private async failExecution(
		execution: typeof tables.workflowExecution.$inferSelect,
		errorMessage: string,
	): Promise<void> {
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));

		logger.error("Workflow execution failed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
			error: errorMessage,
		});
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}
}
