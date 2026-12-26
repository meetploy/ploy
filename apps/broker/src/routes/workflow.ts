import { randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";
import { and, eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";

import { recordWorkflowOutcome } from "@/operation-outcomes.js";
import {
	endedStepCreatedAt,
	executionUpdatedAt,
	roundEndedSleeps,
	settleExecutions,
	unfinishedStep,
} from "@/workflow-rows.js";

import {
	db,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { isSleepStep } from "@meetploy/db/anonymous-rows";
import { logger, requestLogMode } from "@meetploy/logger";
import {
	extractTraceId,
	fullHour,
	WORKFLOW_DISPATCH_HEADER,
} from "@meetploy/shared";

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
	sourceDeploymentId?: string;
	workflowName: string;
	input: unknown;
	deploymentHost?: string;
	traceId?: string;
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

interface RetryStepRequest {
	executionId: string;
	stepName: string;
	input?: unknown;
	error: string;
	durationMs?: number;
	attempt: number;
	maxRetries: number;
}

interface GetExecutionRequest {
	executionId: string;
}

interface StoredStepRetryAttempt {
	attempt: number;
	errorMessage: string;
	durationMs: number | null;
}

interface StoredStepIoPayload {
	__ployStepIo: true;
	input?: unknown;
	output?: unknown;
	retryAttempts?: StoredStepRetryAttempt[];
}

function buildStoredStepIoPayload({
	input,
	output,
	retryAttempts,
}: {
	input: unknown;
	output?: unknown;
	retryAttempts?: StoredStepRetryAttempt[];
}): StoredStepIoPayload | unknown {
	if (
		input === undefined &&
		(retryAttempts === undefined || retryAttempts.length === 0)
	) {
		return output;
	}

	return {
		__ployStepIo: true,
		input,
		output,
		retryAttempts,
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

export function extractStepOutput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return value ?? null;
	}

	return value.output ?? null;
}

function extractStepRetryAttempts(value: unknown): StoredStepRetryAttempt[] {
	if (!isStoredStepIoPayload(value) || !Array.isArray(value.retryAttempts)) {
		return [];
	}

	const retryAttempts: StoredStepRetryAttempt[] = [];

	for (const entry of value.retryAttempts) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			typeof entry.attempt !== "number" ||
			typeof entry.errorMessage !== "string"
		) {
			continue;
		}

		retryAttempts.push({
			attempt: entry.attempt,
			errorMessage: entry.errorMessage,
			durationMs:
				typeof entry.durationMs === "number" ? entry.durationMs : null,
		});
	}

	return retryAttempts;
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
			// The default id is made of the exact time.
			...(requestLogMode() === "full"
				? {}
				: { id: randomUUID(), createdAt: fullHour(Date.now()) }),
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

/**
 * Refuses the calls of an invocation that another dispatch has replaced, so that
 * it cannot change what the current one records. An invocation whose execution
 * waits for its next dispatch may still record an outcome, but starts no step.
 * Handlers that predate the header send none and are not checked.
 */
const refuseReplacedDispatch: MiddlewareHandler = async (c, next) => {
	const dispatch = Number(c.req.header(WORKFLOW_DISPATCH_HEADER));
	if (dispatch) {
		const { executionId } = await c.req.json<{ executionId: string }>();
		const execution = await db.query.workflowExecution.findFirst({
			where: { id: executionId },
			columns: { dispatchedAt: true },
		});
		const current = execution?.dispatchedAt?.getTime();
		if (
			execution &&
			current !== dispatch &&
			(current !== undefined || c.req.path.endsWith("/step/start"))
		) {
			logger.warn("Refused a call of a replaced workflow dispatch", {
				executionId,
				path: c.req.path,
			});
			return c.json(
				{ success: false, error: "Replaced by a later dispatch" },
				409,
			);
		}
	}
	return await next();
};

export const workflowRoutes = new Hono();

workflowRoutes.use("/step/*", refuseReplacedDispatch);
workflowRoutes.use("/complete", refuseReplacedDispatch);
workflowRoutes.use("/fail", refuseReplacedDispatch);

// Trigger a new workflow execution
workflowRoutes.post("/trigger", async (c) => {
	try {
		const req: TriggerWorkflowRequest = await c.req.json();
		const anonymous = requestLogMode() !== "full";
		const traceId = anonymous
			? null
			: (req.traceId ??
				extractTraceId((name: string) => c.req.header(name) ?? null) ??
				null);

		const [execution] = await db
			.insert(tables.workflowExecution)
			.values({
				// The default id is made of the exact time.
				...(anonymous
					? { id: randomUUID(), updatedAt: fullHour(Date.now()) }
					: {}),
				workflowId: req.workflowId,
				sourceProjectId: req.sourceProjectId,
				sourceDeploymentId: req.sourceDeploymentId,
				workflowName: req.workflowName,
				deploymentHost: req.deploymentHost,
				traceId,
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
					attempt: s.attempt,
					maxRetries: s.maxRetries,
					retryAttempts: extractStepRetryAttempts(s.output),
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
					output: buildStoredStepIoPayload({
						input: req.input ?? extractStepInput(existingStep.output),
						output: extractStepOutput(existingStep.output) ?? undefined,
						retryAttempts: extractStepRetryAttempts(existingStep.output),
					}),
					// Bump timestamp so timeout enforcement treats resumed steps as freshly started
					createdAt: new Date(),
				})
				.where(unfinishedStep(idempotencyKey));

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
				updatedAt: executionUpdatedAt(),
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
				...(requestLogMode() === "full" ? {} : { id: randomUUID() }),
				workflowExecutionId: req.executionId,
				stepName: req.stepName,
				stepIndex: req.stepIndex,
				status: WorkflowStepExecutionStatus.RUNNING,
				output: buildStoredStepIoPayload({ input: req.input }),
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

// Record a failed retry attempt while keeping the step in-progress
workflowRoutes.post("/step/retry", async (c) => {
	try {
		const req: RetryStepRequest = await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		const existingStep = await db.query.workflowStepExecution.findFirst({
			where: { idempotencyKey },
		});

		const retryAttempts = [
			...extractStepRetryAttempts(existingStep?.output),
			{
				attempt: req.attempt,
				errorMessage: req.error,
				durationMs: req.durationMs ?? null,
			},
		];

		await db
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.RUNNING,
				output: buildStoredStepIoPayload({
					input: req.input ?? extractStepInput(existingStep?.output),
					output: extractStepOutput(existingStep?.output) ?? undefined,
					retryAttempts,
				}),
				errorMessage: null,
				durationMs: req.durationMs,
				attempt: req.attempt,
				maxRetries: req.maxRetries,
			})
			.where(unfinishedStep(idempotencyKey));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to record retry attempt", {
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

		const complete = async (database: Pick<typeof db, "update">) =>
			await database
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.COMPLETED,
					createdAt: endedStepCreatedAt(),
					output: buildStoredStepIoPayload({
						input: req.input ?? extractStepInput(existingStep?.output),
						output: req.output,
						retryAttempts: extractStepRetryAttempts(existingStep?.output),
					}),
					errorMessage: null,
					durationMs: req.durationMs,
					attempt: req.attempt,
					maxRetries: req.maxRetries,
				})
				.where(unfinishedStep(idempotencyKey));

		if (isSleepStep(req.stepName)) {
			// The execution may have been cancelled since the sleep began, and then
			// nothing looks at this step again.
			await db.transaction(async (tx) => {
				await complete(tx);
				await roundEndedSleeps(req.executionId, tx);
			});
		} else {
			await complete(db);
		}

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
				createdAt: endedStepCreatedAt(),
				output: buildStoredStepIoPayload({
					input: req.input ?? extractStepInput(existingStep?.output),
					retryAttempts: extractStepRetryAttempts(existingStep?.output),
				}),
				errorMessage: req.error,
				durationMs: req.durationMs,
				attempt: req.attempt,
				maxRetries: req.maxRetries,
			})
			.where(unfinishedStep(idempotencyKey));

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

		await recordWorkflowOutcome(req.executionId, "success", {
			output: req.output,
		});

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

		await recordWorkflowOutcome(req.executionId, "failure", {
			errorMessage: req.error,
		});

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

		await settleExecutions(
			{ status: WorkflowExecutionStatus.CANCELLED, completedAt: new Date() },
			eq(tables.workflowExecution.id, req.executionId),
		);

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
