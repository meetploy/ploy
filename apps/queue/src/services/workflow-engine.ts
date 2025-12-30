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
		const stepOrder = execution.stepOrder as string[];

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
				stepCount: stepOrder.length,
			});
		}

		// Check if all steps are done
		if (execution.currentStepIndex >= stepOrder.length) {
			await this.completeExecution(execution);
			return;
		}

		// Get current step
		const stepName = stepOrder[execution.currentStepIndex];
		const idempotencyKey = `${execution.id}:${execution.currentStepIndex}`;

		// Check if this step already completed (idempotency)
		const existingStep = await db.query.workflowStepExecution.findFirst({
			where: {
				idempotencyKey: { eq: idempotencyKey },
				status: { eq: WorkflowStepExecutionStatus.COMPLETED },
			},
		});

		if (existingStep) {
			// Step already completed, move to next
			await db
				.update(tables.workflowExecution)
				.set({
					currentStepIndex: execution.currentStepIndex + 1,
				})
				.where(eq(tables.workflowExecution.id, execution.id));

			logger.debug("Step already completed, skipping", {
				executionId: execution.id,
				stepName,
				stepIndex: execution.currentStepIndex,
			});
			return;
		}

		// Execute the step
		await this.executeStep(execution, stepName, idempotencyKey);
	}

	private async executeStep(
		execution: typeof tables.workflowExecution.$inferSelect,
		stepName: string,
		idempotencyKey: string,
	): Promise<void> {
		const startTime = Date.now();

		// Get previous step output as input (or workflow input for first step)
		let input = execution.input;
		if (execution.currentStepIndex > 0) {
			const prevStepExecution = await db.query.workflowStepExecution.findFirst({
				where: {
					workflowExecutionId: { eq: execution.id },
					stepIndex: { eq: execution.currentStepIndex - 1 },
					status: { eq: WorkflowStepExecutionStatus.COMPLETED },
				},
			});
			if (prevStepExecution) {
				input = prevStepExecution.output;
			}
		}

		// Create or update step execution record
		let stepExecution = await db.query.workflowStepExecution.findFirst({
			where: {
				idempotencyKey: { eq: idempotencyKey },
			},
		});

		if (!stepExecution) {
			[stepExecution] = await db
				.insert(tables.workflowStepExecution)
				.values({
					workflowExecutionId: execution.id,
					stepName,
					stepIndex: execution.currentStepIndex,
					status: WorkflowStepExecutionStatus.RUNNING,
					input,
					idempotencyKey,
					startedAt: new Date(),
				})
				.returning();
		} else if (stepExecution.status !== WorkflowStepExecutionStatus.RUNNING) {
			await db
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.RUNNING,
					startedAt: new Date(),
				})
				.where(eq(tables.workflowStepExecution.id, stepExecution.id));
		}

		logger.info("Executing workflow step", {
			executionId: execution.id,
			stepName,
			stepIndex: execution.currentStepIndex,
		});

		try {
			// Get the project's latest deployment
			const project = await db.query.project.findFirst({
				where: {
					id: { eq: execution.projectId },
				},
			});

			if (!project || !project.latestDeploymentId) {
				throw new Error("Project or deployment not found");
			}

			// Call the handler's step endpoint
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
					stepName,
					stepIndex: execution.currentStepIndex,
					input,
				}),
			});

			const durationMs = Date.now() - startTime;

			if (!response.ok) {
				const errorText = await response.text();
				throw new Error(`Handler returned ${response.status}: ${errorText}`);
			}

			const result = await response.json();

			// Mark step as completed
			await db
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.COMPLETED,
					output: result,
					durationMs,
					completedAt: new Date(),
				})
				.where(eq(tables.workflowStepExecution.id, stepExecution.id));

			// Move to next step
			await db
				.update(tables.workflowExecution)
				.set({
					currentStepIndex: execution.currentStepIndex + 1,
				})
				.where(eq(tables.workflowExecution.id, execution.id));

			logger.info("Workflow step completed", {
				executionId: execution.id,
				stepName,
				stepIndex: execution.currentStepIndex,
				durationMs,
			});
		} catch (error) {
			const durationMs = Date.now() - startTime;
			const errorMessage =
				error instanceof Error ? error.message : String(error);

			// Mark step as failed
			await db
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.FAILED,
					errorMessage,
					durationMs,
					completedAt: new Date(),
				})
				.where(eq(tables.workflowStepExecution.id, stepExecution.id));

			// Mark execution as failed
			await db
				.update(tables.workflowExecution)
				.set({
					status: WorkflowExecutionStatus.FAILED,
					errorMessage,
					completedAt: new Date(),
				})
				.where(eq(tables.workflowExecution.id, execution.id));

			logger.error("Workflow step failed", {
				executionId: execution.id,
				stepName,
				stepIndex: execution.currentStepIndex,
				error: errorMessage,
			});
		}
	}

	private async completeExecution(
		execution: typeof tables.workflowExecution.$inferSelect,
	): Promise<void> {
		// Get the last step's output as the workflow output
		const stepOrder = execution.stepOrder as string[];
		const lastStepExecution = await db.query.workflowStepExecution.findFirst({
			where: {
				workflowExecutionId: { eq: execution.id },
				stepIndex: { eq: stepOrder.length - 1 },
				status: { eq: WorkflowStepExecutionStatus.COMPLETED },
			},
		});

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.COMPLETED,
				output: lastStepExecution?.output ?? null,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));

		logger.info("Workflow execution completed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
		});
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}
}
