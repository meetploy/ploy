import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, ProjectStatus, WorkflowExecutionStatus } from "@ploy/db";

import type { ServerTypes } from "@/vars.js";

// Helper to verify user has access to project
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ project: { id: string; usesQueue: boolean } }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: { eq: userId },
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			organizationId: { in: orgIds },
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	return { project: { id: project.id, usesQueue: project.usesQueue } };
}

const workflow = new OpenAPIHono<ServerTypes>();

const QUEUE_SERVICE_URL =
	process.env.QUEUE_SERVICE_URL || "http://localhost:4005";

// List workflow executions
const listExecutionsRoute = createRoute({
	method: "get",
	path: "/{id}/workflow/executions",
	request: {
		params: z.object({
			id: z.string(),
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
								input: z.unknown(),
								output: z.unknown().nullable(),
								error: z.string().nullable(),
								startedAt: z.string(),
								completedAt: z.string().nullable(),
							}),
						),
						total: z.number(),
					}),
				},
			},
			description: "List of workflow executions",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Queue not enabled",
		},
	},
});

workflow.openapi(listExecutionsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	const { workflowName, status, limit, offset } = c.req.valid("query");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const url = new URL(
		`${QUEUE_SERVICE_URL}/workflow/projects/${id}/executions`,
	);
	if (workflowName) {
		url.searchParams.set("workflowName", workflowName);
	}
	if (status) {
		url.searchParams.set("status", status);
	}
	url.searchParams.set("limit", limit.toString());
	url.searchParams.set("offset", offset.toString());

	const response = await fetch(url.toString());
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Get execution details
const getExecutionRoute = createRoute({
	method: "get",
	path: "/{id}/workflow/executions/{executionId}",
	request: {
		params: z.object({
			id: z.string(),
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
							error: z.string().nullable(),
							startedAt: z.string(),
							completedAt: z.string().nullable(),
						}),
						steps: z.array(
							z.object({
								id: z.string(),
								stepIndex: z.number(),
								stepName: z.string(),
								status: z.string(),
								input: z.unknown(),
								output: z.unknown().nullable(),
								error: z.string().nullable(),
								startedAt: z.string(),
								completedAt: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description: "Execution details",
		},
	},
});

workflow.openapi(getExecutionRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, executionId } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/workflow/projects/${id}/executions/${executionId}`,
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Cancel execution
const cancelExecutionRoute = createRoute({
	method: "post",
	path: "/{id}/workflow/executions/{executionId}/cancel",
	request: {
		params: z.object({
			id: z.string(),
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

workflow.openapi(cancelExecutionRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, executionId } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/workflow/projects/${id}/executions/${executionId}/cancel`,
		{ method: "POST" },
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Retry execution
const retryExecutionRoute = createRoute({
	method: "post",
	path: "/{id}/workflow/executions/{executionId}/retry",
	request: {
		params: z.object({
			id: z.string(),
			executionId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						newExecutionId: z.string().optional(),
					}),
				},
			},
			description: "Execution retried",
		},
	},
});

workflow.openapi(retryExecutionRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, executionId } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/workflow/projects/${id}/executions/${executionId}/retry`,
		{ method: "POST" },
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Get workflow statistics
const getWorkflowStatsRoute = createRoute({
	method: "get",
	path: "/{id}/workflow/stats",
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

workflow.openapi(getWorkflowStatsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/workflow/projects/${id}/stats`,
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

export default workflow;
