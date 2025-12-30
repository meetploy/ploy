import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, eq, tables, WorkflowExecutionStatus } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ServerTypes } from "@/types.js";

export const workflowRoutes = new OpenAPIHono<ServerTypes>();

// Trigger a workflow execution
const triggerRoute = createRoute({
	method: "post",
	path: "/trigger",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						workflowName: z.string(),
						input: z.unknown().optional(),
						stepOrder: z.array(z.string()),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						executionId: z.string(),
					}),
				},
			},
			description: "Workflow triggered",
		},
	},
});

workflowRoutes.openapi(triggerRoute, async (c) => {
	const { projectId, workflowName, input, stepOrder } = c.req.valid("json");

	if (!stepOrder || stepOrder.length === 0) {
		throw new HTTPException(400, {
			message: "Workflow must have at least one step",
		});
	}

	const [execution] = await db
		.insert(tables.workflowExecution)
		.values({
			projectId,
			workflowName,
			input,
			stepOrder,
			status: WorkflowExecutionStatus.PENDING,
		})
		.returning();

	logger.info("Workflow triggered", {
		executionId: execution.id,
		projectId,
		workflowName,
		stepCount: stepOrder.length,
	});

	return c.json({ executionId: execution.id });
});

// Get execution status
const getExecutionRoute = createRoute({
	method: "get",
	path: "/execution/{executionId}",
	request: {
		params: z.object({
			executionId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						workflowName: z.string(),
						status: z.string(),
						currentStep: z.string().nullable(),
						input: z.unknown(),
						output: z.unknown().nullable(),
						error: z.string().nullable(),
						startedAt: z.string().nullable(),
						completedAt: z.string().nullable(),
					}),
				},
			},
			description: "Execution status",
		},
	},
});

workflowRoutes.openapi(getExecutionRoute, async (c) => {
	const { executionId } = c.req.valid("param");

	const execution = await db.query.workflowExecution.findFirst({
		where: {
			id: { eq: executionId },
		},
	});

	if (!execution) {
		throw new HTTPException(404, { message: "Execution not found" });
	}

	const stepOrder = execution.stepOrder as string[];
	const currentStep =
		execution.currentStepIndex < stepOrder.length
			? stepOrder[execution.currentStepIndex]
			: null;

	return c.json({
		id: execution.id,
		workflowName: execution.workflowName,
		status: execution.status,
		currentStep,
		input: execution.input,
		output: execution.output,
		error: execution.errorMessage,
		startedAt: execution.startedAt?.toISOString() ?? null,
		completedAt: execution.completedAt?.toISOString() ?? null,
	});
});

// Cancel an execution
const cancelRoute = createRoute({
	method: "post",
	path: "/cancel/{executionId}",
	request: {
		params: z.object({
			executionId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
					}),
				},
			},
			description: "Execution cancelled",
		},
	},
});

workflowRoutes.openapi(cancelRoute, async (c) => {
	const { executionId } = c.req.valid("param");

	const execution = await db.query.workflowExecution.findFirst({
		where: {
			id: { eq: executionId },
		},
	});

	if (!execution) {
		throw new HTTPException(404, { message: "Execution not found" });
	}

	if (
		execution.status === WorkflowExecutionStatus.COMPLETED ||
		execution.status === WorkflowExecutionStatus.FAILED ||
		execution.status === WorkflowExecutionStatus.CANCELLED
	) {
		throw new HTTPException(400, {
			message: "Execution already completed or cancelled",
		});
	}

	await db
		.update(tables.workflowExecution)
		.set({
			status: WorkflowExecutionStatus.CANCELLED,
			completedAt: new Date(),
		})
		.where(eq(tables.workflowExecution.id, executionId));

	logger.info("Workflow execution cancelled", { executionId });

	return c.json({ success: true });
});

// List executions for a project (for UI)
const listExecutionsRoute = createRoute({
	method: "get",
	path: "/projects/{projectId}/executions",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
		query: z.object({
			workflowName: z.string().optional(),
			status: z.nativeEnum(WorkflowExecutionStatus).optional(),
			limit: z.coerce.number().default(50),
			offset: z.coerce.number().default(0),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						executions: z.array(
							z.object({
								id: z.string(),
								workflowName: z.string(),
								status: z.string(),
								currentStepIndex: z.number(),
								totalSteps: z.number(),
								createdAt: z.string(),
								startedAt: z.string().nullable(),
								completedAt: z.string().nullable(),
							}),
						),
						total: z.number(),
					}),
				},
			},
			description: "List of executions",
		},
	},
});

workflowRoutes.openapi(listExecutionsRoute, async (c) => {
	const { projectId } = c.req.valid("param");
	const { workflowName, status, limit, offset } = c.req.valid("query");

	const where: Record<string, unknown> = { projectId: { eq: projectId } };
	if (workflowName) {
		where.workflowName = { eq: workflowName };
	}
	if (status) {
		where.status = { eq: status };
	}

	const executions = await db.query.workflowExecution.findMany({
		where,
		limit,
		offset,
		orderBy: (t, { desc }) => [desc(t.createdAt)],
	});

	const allExecutions = await db.query.workflowExecution.findMany({
		where,
	});

	return c.json({
		executions: executions.map((e) => ({
			id: e.id,
			workflowName: e.workflowName,
			status: e.status,
			currentStepIndex: e.currentStepIndex,
			totalSteps: (e.stepOrder as string[]).length,
			createdAt: e.createdAt.toISOString(),
			startedAt: e.startedAt?.toISOString() ?? null,
			completedAt: e.completedAt?.toISOString() ?? null,
		})),
		total: allExecutions.length,
	});
});

// Get execution details with steps
const getExecutionDetailsRoute = createRoute({
	method: "get",
	path: "/projects/{projectId}/executions/{executionId}",
	request: {
		params: z.object({
			projectId: z.string(),
			executionId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						execution: z.object({
							id: z.string(),
							workflowName: z.string(),
							status: z.string(),
							input: z.unknown(),
							output: z.unknown().nullable(),
							errorMessage: z.string().nullable(),
							stepOrder: z.array(z.string()),
							currentStepIndex: z.number(),
							createdAt: z.string(),
							startedAt: z.string().nullable(),
							completedAt: z.string().nullable(),
						}),
						steps: z.array(
							z.object({
								id: z.string(),
								stepName: z.string(),
								stepIndex: z.number(),
								status: z.string(),
								input: z.unknown(),
								output: z.unknown().nullable(),
								errorMessage: z.string().nullable(),
								durationMs: z.number().nullable(),
								startedAt: z.string().nullable(),
								completedAt: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description: "Execution details with steps",
		},
	},
});

workflowRoutes.openapi(getExecutionDetailsRoute, async (c) => {
	const { projectId, executionId } = c.req.valid("param");

	const execution = await db.query.workflowExecution.findFirst({
		where: {
			id: { eq: executionId },
			projectId: { eq: projectId },
		},
		with: {
			stepExecutions: {
				orderBy: (t, { asc }) => [asc(t.stepIndex)],
			},
		},
	});

	if (!execution) {
		throw new HTTPException(404, { message: "Execution not found" });
	}

	return c.json({
		execution: {
			id: execution.id,
			workflowName: execution.workflowName,
			status: execution.status,
			input: execution.input,
			output: execution.output,
			errorMessage: execution.errorMessage,
			stepOrder: execution.stepOrder as string[],
			currentStepIndex: execution.currentStepIndex,
			createdAt: execution.createdAt.toISOString(),
			startedAt: execution.startedAt?.toISOString() ?? null,
			completedAt: execution.completedAt?.toISOString() ?? null,
		},
		steps: execution.stepExecutions.map((s) => ({
			id: s.id,
			stepName: s.stepName,
			stepIndex: s.stepIndex,
			status: s.status,
			input: s.input,
			output: s.output,
			errorMessage: s.errorMessage,
			durationMs: s.durationMs,
			startedAt: s.startedAt?.toISOString() ?? null,
			completedAt: s.completedAt?.toISOString() ?? null,
		})),
	});
});

// Retry a failed execution
const retryExecutionRoute = createRoute({
	method: "post",
	path: "/projects/{projectId}/executions/{executionId}/retry",
	request: {
		params: z.object({
			projectId: z.string(),
			executionId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						newExecutionId: z.string(),
					}),
				},
			},
			description: "New execution created",
		},
	},
});

workflowRoutes.openapi(retryExecutionRoute, async (c) => {
	const { projectId, executionId } = c.req.valid("param");

	const execution = await db.query.workflowExecution.findFirst({
		where: {
			id: { eq: executionId },
			projectId: { eq: projectId },
		},
	});

	if (!execution) {
		throw new HTTPException(404, { message: "Execution not found" });
	}

	// Create a new execution with the same parameters
	const [newExecution] = await db
		.insert(tables.workflowExecution)
		.values({
			projectId: execution.projectId,
			workflowName: execution.workflowName,
			input: execution.input,
			stepOrder: execution.stepOrder,
			status: WorkflowExecutionStatus.PENDING,
		})
		.returning();

	logger.info("Workflow execution retried", {
		originalExecutionId: executionId,
		newExecutionId: newExecution.id,
		projectId,
	});

	return c.json({ newExecutionId: newExecution.id });
});

// Get workflow statistics
const getWorkflowStatsRoute = createRoute({
	method: "get",
	path: "/projects/{projectId}/stats",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						workflows: z.array(
							z.object({
								workflowName: z.string(),
								pending: z.number(),
								running: z.number(),
								completed: z.number(),
								failed: z.number(),
								cancelled: z.number(),
							}),
						),
						totals: z.object({
							pending: z.number(),
							running: z.number(),
							completed: z.number(),
							failed: z.number(),
							cancelled: z.number(),
						}),
					}),
				},
			},
			description: "Workflow statistics",
		},
	},
});

workflowRoutes.openapi(getWorkflowStatsRoute, async (c) => {
	const { projectId } = c.req.valid("param");

	const executions = await db.query.workflowExecution.findMany({
		where: {
			projectId: { eq: projectId },
		},
	});

	const workflowStats = new Map<
		string,
		{
			pending: number;
			running: number;
			completed: number;
			failed: number;
			cancelled: number;
		}
	>();

	const totals = {
		pending: 0,
		running: 0,
		completed: 0,
		failed: 0,
		cancelled: 0,
	};

	for (const exec of executions) {
		if (!workflowStats.has(exec.workflowName)) {
			workflowStats.set(exec.workflowName, {
				pending: 0,
				running: 0,
				completed: 0,
				failed: 0,
				cancelled: 0,
			});
		}

		const stats = workflowStats.get(exec.workflowName)!;
		switch (exec.status) {
			case WorkflowExecutionStatus.PENDING:
				stats.pending++;
				totals.pending++;
				break;
			case WorkflowExecutionStatus.RUNNING:
				stats.running++;
				totals.running++;
				break;
			case WorkflowExecutionStatus.COMPLETED:
				stats.completed++;
				totals.completed++;
				break;
			case WorkflowExecutionStatus.FAILED:
				stats.failed++;
				totals.failed++;
				break;
			case WorkflowExecutionStatus.CANCELLED:
				stats.cancelled++;
				totals.cancelled++;
				break;
		}
	}

	return c.json({
		workflows: Array.from(workflowStats.entries()).map(
			([workflowName, stats]) => ({
				workflowName,
				...stats,
			}),
		),
		totals,
	});
});
