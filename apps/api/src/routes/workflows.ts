import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	db,
	ProjectStatus,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

const workflowRoutes = new OpenAPIHono<ServerTypes>();

interface StoredStepIoPayload {
	__ployStepIo: true;
	input?: unknown;
	output?: unknown;
	retryAttempts?: StoredStepRetryAttempt[];
}

interface StoredStepRetryAttempt {
	attempt: number;
	errorMessage: string;
	durationMs: number | null;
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

// Helper to verify user has access to project
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ projectId: string; organizationId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organizationId);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	return { projectId: project.id, organizationId: project.organizationId };
}

// List workflow bindings for a project
const listWorkflowBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/workflow-bindings",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						bindings: z.array(
							z.object({
								id: z.string(),
								bindingName: z.string(),
								workflowId: z.string(),
								workflowName: z.string(),
							}),
						),
					}),
				},
			},
			description: "List of workflow bindings for the project",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found",
		},
	},
});

workflowRoutes.openapi(listWorkflowBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	await verifyProjectAccess(user.id, id);

	// Get all workflow bindings for this project with workflow info
	const bindings = await db.query.projectWorkflowBinding.findMany({
		where: {
			projectId: id,
		},
		with: {
			workflow: true,
		},
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				workflowId: b.workflowId,
				workflowName: b.workflow?.name ?? "unknown",
			})),
		},
		200,
	);
});

// List workflow executions
const listWorkflowExecutionsRoute = createRoute({
	method: "get",
	path: "/{id}/workflows/{workflowId}/executions",
	request: {
		params: z.object({
			id: z.string(),
			workflowId: z.string(),
		}),
		query: z.object({
			status: z
				.enum(["pending", "running", "completed", "failed", "cancelled"])
				.optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
			/** Duration string: "1h", "24h", "7d", "30d", "30m", or raw seconds */
			since: z
				.string()
				.regex(/^\d+(s|m|h|d)?$/)
				.optional(),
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
								startedAt: z.string().nullable(),
								completedAt: z.string().nullable(),
								durationMs: z.number().nullable(),
								stepsCount: z.number(),
								stepsCompleted: z.number(),
								errorMessage: z.string().nullable(),
								createdAt: z.string(),
							}),
						),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Workflow executions",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project or workflow not found",
		},
	},
});

workflowRoutes.openapi(listWorkflowExecutionsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, workflowId } = c.req.param();
	const {
		status,
		limit: limitStr,
		offset: offsetStr,
		since,
	} = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr ?? "50", 10)), 100);
	const offset = Math.max(0, parseInt(offsetStr ?? "0", 10));

	// Resolve `since` to a Date threshold
	let sinceDate: Date | null = null;
	if (since) {
		const match = since.match(/^(\d+)(s|m|h|d)?$/);
		if (match) {
			const val = parseInt(match[1], 10);
			const unit = match[2] ?? "s";
			const multipliers: Record<string, number> = {
				s: 1000,
				m: 60_000,
				h: 3_600_000,
				d: 86_400_000,
			};
			sinceDate = new Date(Date.now() - val * (multipliers[unit] ?? 1000));
		}
	}

	await verifyProjectAccess(user.id, id);

	// Verify the workflow binding exists for this project
	const binding = await db.query.projectWorkflowBinding.findFirst({
		where: {
			projectId: id,
			workflowId,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Workflow binding not found for this project",
		});
	}

	// Build where clause
	const statusMap: Record<string, WorkflowExecutionStatus> = {
		pending: WorkflowExecutionStatus.PENDING,
		running: WorkflowExecutionStatus.RUNNING,
		completed: WorkflowExecutionStatus.COMPLETED,
		failed: WorkflowExecutionStatus.FAILED,
		cancelled: WorkflowExecutionStatus.CANCELLED,
	};

	const whereClause: {
		workflowId: string;
		status?: { eq: WorkflowExecutionStatus };
		createdAt?: { gte: Date };
	} = {
		workflowId,
	};

	if (status && statusMap[status]) {
		whereClause.status = { eq: statusMap[status] };
	}

	if (sinceDate) {
		whereClause.createdAt = { gte: sinceDate };
	}

	// Get executions with step counts
	const executions = await db.query.workflowExecution.findMany({
		where: whereClause,
		with: {
			stepExecutions: true,
		},
		limit,
		offset,
		orderBy: (workflowExecution, { desc }) => [
			desc(workflowExecution.createdAt),
		],
	});

	// Get total count
	const allExecutions = await db.query.workflowExecution.findMany({
		where: whereClause,
	});

	return c.json(
		{
			executions: executions.map((e) => {
				const stepsCount = e.stepExecutions?.length ?? 0;
				const stepsCompleted =
					e.stepExecutions?.filter(
						(s) => s.status === WorkflowStepExecutionStatus.COMPLETED,
					).length ?? 0;

				let durationMs: number | null = null;
				if (e.startedAt && e.completedAt) {
					durationMs = e.completedAt.getTime() - e.startedAt.getTime();
				}

				return {
					id: e.id,
					workflowName: e.workflowName,
					status: e.status,
					startedAt: e.startedAt?.toISOString() ?? null,
					completedAt: e.completedAt?.toISOString() ?? null,
					durationMs,
					stepsCount,
					stepsCompleted,
					errorMessage: e.errorMessage,
					createdAt: e.createdAt.toISOString(),
				};
			}),
			total: allExecutions.length,
			limit,
			offset,
		},
		200,
	);
});

// Get execution details with steps
const getExecutionDetailsRoute = createRoute({
	method: "get",
	path: "/{id}/workflows/{workflowId}/executions/{executionId}",
	request: {
		params: z.object({
			id: z.string(),
			workflowId: z.string(),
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
							workflowId: z.string(),
							workflowName: z.string(),
							status: z.string(),
							input: z.any().nullable(),
							output: z.any().nullable(),
							errorMessage: z.string().nullable(),
							startedAt: z.string().nullable(),
							completedAt: z.string().nullable(),
							durationMs: z.number().nullable(),
							createdAt: z.string(),
						}),
						steps: z.array(
							z.object({
								id: z.string(),
								stepName: z.string(),
								stepIndex: z.number(),
								status: z.string(),
								durationMs: z.number().nullable(),
								input: z.any().nullable(),
								output: z.any().nullable(),
								errorMessage: z.string().nullable(),
								attempt: z.number().nullable(),
								maxRetries: z.number().nullable(),
								retryAttempts: z.array(
									z.object({
										attempt: z.number(),
										errorMessage: z.string(),
										durationMs: z.number().nullable(),
									}),
								),
								createdAt: z.string(),
							}),
						),
					}),
				},
			},
			description: "Execution details with steps",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project, workflow, or execution not found",
		},
	},
});

workflowRoutes.openapi(getExecutionDetailsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, workflowId, executionId } = c.req.param();

	await verifyProjectAccess(user.id, id);

	// Verify the workflow binding exists for this project
	const binding = await db.query.projectWorkflowBinding.findFirst({
		where: {
			projectId: id,
			workflowId,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Workflow binding not found for this project",
		});
	}

	// Get execution with steps
	const execution = await db.query.workflowExecution.findFirst({
		where: {
			id: executionId,
			workflowId,
		},
		with: {
			stepExecutions: {
				orderBy: (stepExecution, { asc }) => [asc(stepExecution.stepIndex)],
			},
		},
	});

	if (!execution) {
		throw new HTTPException(404, {
			message: "Execution not found",
		});
	}

	let durationMs: number | null = null;
	if (execution.startedAt && execution.completedAt) {
		durationMs =
			execution.completedAt.getTime() - execution.startedAt.getTime();
	}

	return c.json(
		{
			execution: {
				id: execution.id,
				workflowId: execution.workflowId,
				workflowName: execution.workflowName,
				status: execution.status,
				input: execution.input,
				output: execution.output,
				errorMessage: execution.errorMessage,
				startedAt: execution.startedAt?.toISOString() ?? null,
				completedAt: execution.completedAt?.toISOString() ?? null,
				durationMs,
				createdAt: execution.createdAt.toISOString(),
			},
			steps: (execution.stepExecutions ?? []).map((s) => ({
				id: s.id,
				stepName: s.stepName,
				stepIndex: s.stepIndex,
				status: s.status,
				durationMs: s.durationMs,
				input: extractStepInput(s.output),
				output: extractStepOutput(s.output),
				errorMessage: s.errorMessage,
				attempt: s.attempt ?? null,
				maxRetries: s.maxRetries ?? null,
				retryAttempts: extractStepRetryAttempts(s.output),
				createdAt: s.createdAt.toISOString(),
			})),
		},
		200,
	);
});

export default workflowRoutes;
