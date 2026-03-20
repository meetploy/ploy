import { Decimal } from "decimal.js";
import { and, eq, ne } from "drizzle-orm";
import { Hono } from "hono";

import {
	db,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

// Workflow pricing constants
const WORKFLOW_EXECUTION_RATE = new Decimal("0.00001"); // $10 / 1M executions

function calculateWorkflowPrice(executionCount: number): string {
	return WORKFLOW_EXECUTION_RATE.mul(executionCount).toString();
}

function generateIdempotencyKey(executionId: string, stepName: string): string {
	return `${executionId}:${stepName}`;
}

// Workflow request types
interface TriggerWorkflowRequest {
	workflowId: string;
	organizationId: string;
	sourceProjectId?: string;
	workflowName: string;
	input: unknown;
	deploymentHost?: string;
}

interface CompleteStepRequest {
	executionId: string;
	stepName: string;
	input?: unknown;
	output: unknown;
	durationMs?: number;
	attempt?: number;
	maxRetries?: number;
}

interface FailStepRequest {
	executionId: string;
	stepName: string;
	input?: unknown;
	error: string;
	durationMs?: number;
	attempt?: number;
	maxRetries?: number;
}

interface GetExecutionRequest {
	executionId: string;
}

interface StoredStepIoPayload {
	__ployStepIo: true;
	input?: unknown;
	output?: unknown;
}

function buildStoredStepIoPayload(
	input: unknown,
	output?: unknown,
): StoredStepIoPayload | unknown {
	if (input === undefined) {
		return output;
	}

	return {
		__ployStepIo: true,
		input,
		output,
	};
}

function isStoredStepIoPayload(value: unknown): value is StoredStepIoPayload {
	return (
		typeof value === "object" &&
		value !== null &&
		"__ployStepIo" in value &&
		(value as { __ployStepIo?: unknown }).__ployStepIo === true
	);
}

function extractStepInput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return null;
	}

	return value.input ?? null;
}

function extractStepOutput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return value ?? null;
	}

	return value.output ?? null;
}

async function logWorkflowUsage(
	organizationId: string,
	workflowId: string,
	executionCount: number,
	stepCount: number,
	metadata?: Record<string, unknown>,
): Promise<void> {
	try {
		const price = calculateWorkflowPrice(executionCount);
		await db.insert(tables.workflowUsageLog).values({
			organizationId,
			workflowId,
			executionCount,
			stepCount,
			price,
			metadata,
		});
	} catch (error) {
		logger.warn("Failed to log workflow usage", {
			organizationId,
			workflowId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

export const workflowRoutes = new Hono();

// Trigger a new workflow execution
workflowRoutes.post("/trigger", async (c) => {
	try {
		const req: TriggerWorkflowRequest = await c.req.json();

		const [execution] = await db
			.insert(tables.workflowExecution)
			.values({
				workflowId: req.workflowId,
				sourceProjectId: req.sourceProjectId,
				workflowName: req.workflowName,
				deploymentHost: req.deploymentHost,
				input: req.input,
				status: WorkflowExecutionStatus.PENDING,
			})
			.returning();

		await logWorkflowUsage(req.organizationId, req.workflowId, 1, 0, {
			operation: "trigger",
			workflowName: req.workflowName,
		});

		return c.json({
			success: true,
			executionId: execution.id,
		});
	} catch (error) {
		logger.error("Failed to trigger workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Get workflow execution status
workflowRoutes.post("/status", async (c) => {
	try {
		const req: GetExecutionRequest = await c.req.json();

		const execution = await db.query.workflowExecution.findFirst({
			where: { id: req.executionId },
			with: {
				stepExecutions: {
					orderBy: (s, { asc }) => asc(s.stepIndex),
				},
			},
		});

		if (!execution) {
			return c.json({ success: false, error: "Execution not found" }, 404);
		}

		return c.json({
			success: true,
			execution: {
				id: execution.id,
				workflowName: execution.workflowName,
				status: execution.status,
				input: execution.input,
				output: execution.output,
				error: execution.errorMessage,
				startedAt: execution.startedAt,
				completedAt: execution.completedAt,
				steps: execution.stepExecutions.map((s) => ({
					stepName: s.stepName,
					stepIndex: s.stepIndex,
					status: s.status,
					input: extractStepInput(s.output),
					output: extractStepOutput(s.output),
					error: s.errorMessage,
					durationMs: s.durationMs,
				})),
			},
		});
	} catch (error) {
		logger.error("Failed to get workflow status", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Start a step (called by handler runtime)
workflowRoutes.post("/step/start", async (c) => {
	try {
		const req: {
			executionId: string;
			stepName: string;
			stepIndex: number;
			input?: unknown;
		} = await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		// Check if step already exists (idempotency)
		const existingStep = await db.query.workflowStepExecution.findFirst({
			where: {
				idempotencyKey,
			},
		});

		if (existingStep) {
			if (existingStep.status === WorkflowStepExecutionStatus.COMPLETED) {
				// Step already completed — return cached result (idempotency)
				return c.json({
					success: true,
					stepId: existingStep.id,
					status: existingStep.status,
					output: extractStepOutput(existingStep.output),
					alreadyCompleted: true,
				});
			}

			// Step exists but was not completed (e.g. worker crashed mid-step).
			// Reset it to RUNNING so the handler re-executes it.
			// Guard against race: only reset if not yet COMPLETED.
			await db
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.RUNNING,
					errorMessage: null,
					output: buildStoredStepIoPayload(req.input),
					// Bump timestamp so timeout enforcement treats resumed steps as freshly started
					createdAt: new Date(),
				})
				.where(
					and(
						eq(tables.workflowStepExecution.idempotencyKey, idempotencyKey),
						ne(
							tables.workflowStepExecution.status,
							WorkflowStepExecutionStatus.COMPLETED,
						),
					),
				);

			return c.json({
				success: true,
				stepId: existingStep.id,
				status: WorkflowStepExecutionStatus.RUNNING,
				alreadyCompleted: false,
			});
		}

		// Update execution to running only if still pending
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				startedAt: new Date(),
			})
			.where(
				and(
					eq(tables.workflowExecution.id, req.executionId),
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.PENDING),
				),
			);

		// Create step record
		const [step] = await db
			.insert(tables.workflowStepExecution)
			.values({
				workflowExecutionId: req.executionId,
				stepName: req.stepName,
				stepIndex: req.stepIndex,
				status: WorkflowStepExecutionStatus.RUNNING,
				output: buildStoredStepIoPayload(req.input),
				idempotencyKey,
			})
			.returning();

		return c.json({
			success: true,
			stepId: step.id,
			status: step.status,
			alreadyCompleted: false,
		});
	} catch (error) {
		logger.error("Failed to start step", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Complete a step
workflowRoutes.post("/step/complete", async (c) => {
	try {
		const req: CompleteStepRequest = await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		const existingStep = await db.query.workflowStepExecution.findFirst({
			where: { idempotencyKey },
		});

		await db
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.COMPLETED,
				output: buildStoredStepIoPayload(
					req.input ?? extractStepInput(existingStep?.output),
					req.output,
				),
				durationMs: req.durationMs,
				attempt: req.attempt,
				maxRetries: req.maxRetries,
			})
			.where(eq(tables.workflowStepExecution.idempotencyKey, idempotencyKey));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to complete step", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Fail a step
workflowRoutes.post("/step/fail", async (c) => {
	try {
		const req: FailStepRequest = await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		const existingStep = await db.query.workflowStepExecution.findFirst({
			where: { idempotencyKey },
		});

		await db
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.FAILED,
				output: buildStoredStepIoPayload(
					req.input ?? extractStepInput(existingStep?.output),
				),
				errorMessage: req.error,
				durationMs: req.durationMs,
				attempt: req.attempt,
				maxRetries: req.maxRetries,
			})
			.where(eq(tables.workflowStepExecution.idempotencyKey, idempotencyKey));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to fail step", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Complete workflow execution
workflowRoutes.post("/complete", async (c) => {
	try {
		const req: { executionId: string; output: unknown } = await c.req.json();

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.COMPLETED,
				output: req.output,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to complete workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Fail workflow execution
workflowRoutes.post("/fail", async (c) => {
	try {
		const req: { executionId: string; error: string } = await c.req.json();

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: req.error,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to fail workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Cancel workflow execution
workflowRoutes.post("/cancel", async (c) => {
	try {
		const req: { executionId: string } = await c.req.json();

		const execution = await db.query.workflowExecution.findFirst({
			where: { id: req.executionId },
		});

		if (!execution) {
			return c.json({ success: false, error: "Execution not found" }, 404);
		}

		if (
			execution.status === WorkflowExecutionStatus.COMPLETED ||
			execution.status === WorkflowExecutionStatus.FAILED
		) {
			return c.json({
				success: false,
				error: "Cannot cancel completed or failed workflow",
			});
		}

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.CANCELLED,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to cancel workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});
