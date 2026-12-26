import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { runsSince } from "@/lib/run-times.js";
import { assertOrganizationMember } from "@/middleware/organization-role.js";

import { CronExecutionStatus, db, ProjectStatus } from "@meetploy/db";
import { triggerCronBinding } from "@meetploy/tools";

import type { ServerTypes } from "@/vars.js";

const cronRoutes = new OpenAPIHono<ServerTypes>();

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

const cronBindingSchema = z.object({
	id: z.string(),
	bindingName: z.string(),
	cronExpression: z.string(),
	deploymentHost: z.string().nullable(),
});

const cronExecutionSchema = z.object({
	id: z.string(),
	bindingName: z.string(),
	cronExpression: z.string(),
	status: z.string(),
	durationMs: z.number().nullable(),
	errorMessage: z.string().nullable(),
	scheduledTime: z.string(),
	triggeredAt: z.string(),
	completedAt: z.string().nullable(),
	createdAt: z.string(),
});

const listCronBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/cron-bindings",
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
						bindings: z.array(cronBindingSchema),
					}),
				},
			},
			description: "List of cron bindings for the project",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Project not found",
		},
	},
});

cronRoutes.openapi(listCronBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	await verifyProjectAccess(user.id, id);

	const bindings = await db.query.projectCronBinding.findMany({
		where: {
			projectId: id,
		},
		orderBy: (b, { asc }) => asc(b.bindingName),
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				cronExpression: b.cronExpression,
				deploymentHost: b.deploymentHost,
			})),
		},
		200,
	);
});

const listCronExecutionsRoute = createRoute({
	method: "get",
	path: "/{id}/crons/{bindingId}/executions",
	request: {
		params: z.object({
			id: z.string(),
			bindingId: z.string(),
		}),
		query: z.object({
			status: z.enum(["pending", "running", "completed", "failed"]).optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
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
						binding: cronBindingSchema,
						executions: z.array(cronExecutionSchema),
						hasMore: z.boolean(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Cron executions for a binding",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Project or binding not found",
		},
	},
});

cronRoutes.openapi(listCronExecutionsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingId } = c.req.param();
	const {
		status,
		limit: limitStr,
		offset: offsetStr,
		since,
	} = c.req.valid("query");

	const parsedLimit = parseInt(limitStr ?? "", 10);
	const parsedOffset = parseInt(offsetStr ?? "", 10);
	const limit = Number.isFinite(parsedLimit)
		? Math.min(Math.max(1, parsedLimit), 100)
		: 50;
	const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;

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

	const binding = await db.query.projectCronBinding.findFirst({
		where: {
			id: bindingId,
			projectId: id,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Cron binding not found for this project",
		});
	}

	const statusMap: Record<string, CronExecutionStatus> = {
		pending: CronExecutionStatus.PENDING,
		running: CronExecutionStatus.RUNNING,
		completed: CronExecutionStatus.COMPLETED,
		failed: CronExecutionStatus.FAILED,
	};

	const whereClause: {
		projectCronBindingId: string;
		status?: { eq: CronExecutionStatus };
		triggeredAt?: ReturnType<typeof runsSince>;
	} = {
		projectCronBindingId: bindingId,
	};

	if (status && statusMap[status]) {
		whereClause.status = { eq: statusMap[status] };
	}

	if (sinceDate) {
		whereClause.triggeredAt = runsSince(sinceDate);
	}

	// Fetch one extra row to determine `hasMore` without a separate COUNT(*)
	// query — keeps the indexed range scan cheap on large tables.
	const rows = await db.query.cronExecution.findMany({
		where: whereClause,
		limit: limit + 1,
		offset,
		orderBy: (e, { desc }) => [desc(e.triggeredAt), desc(e.id)],
	});

	const hasMore = rows.length > limit;
	const executions = hasMore ? rows.slice(0, limit) : rows;

	return c.json(
		{
			binding: {
				id: binding.id,
				bindingName: binding.bindingName,
				cronExpression: binding.cronExpression,
				deploymentHost: binding.deploymentHost,
			},
			executions: executions.map((e) => ({
				id: e.id,
				bindingName: e.bindingName,
				cronExpression: e.cronExpression,
				status: e.status,
				durationMs: e.durationMs,
				errorMessage: e.errorMessage,
				scheduledTime: e.scheduledTime.toISOString(),
				triggeredAt: e.triggeredAt.toISOString(),
				completedAt: e.completedAt?.toISOString() ?? null,
				createdAt: e.createdAt.toISOString(),
			})),
			hasMore,
			limit,
			offset,
		},
		200,
	);
});

const getCronExecutionRoute = createRoute({
	method: "get",
	path: "/{id}/crons/{bindingId}/executions/{executionId}",
	request: {
		params: z.object({
			id: z.string(),
			bindingId: z.string(),
			executionId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						execution: cronExecutionSchema,
						binding: cronBindingSchema,
					}),
				},
			},
			description: "Cron execution details",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Execution not found",
		},
	},
});

cronRoutes.openapi(getCronExecutionRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingId, executionId } = c.req.param();

	await verifyProjectAccess(user.id, id);

	const binding = await db.query.projectCronBinding.findFirst({
		where: {
			id: bindingId,
			projectId: id,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Cron binding not found for this project",
		});
	}

	const execution = await db.query.cronExecution.findFirst({
		where: {
			id: executionId,
			projectCronBindingId: bindingId,
		},
	});

	if (!execution) {
		throw new HTTPException(404, {
			message: "Execution not found",
		});
	}

	return c.json(
		{
			execution: {
				id: execution.id,
				bindingName: execution.bindingName,
				cronExpression: execution.cronExpression,
				status: execution.status,
				durationMs: execution.durationMs,
				errorMessage: execution.errorMessage,
				scheduledTime: execution.scheduledTime.toISOString(),
				triggeredAt: execution.triggeredAt.toISOString(),
				completedAt: execution.completedAt?.toISOString() ?? null,
				createdAt: execution.createdAt.toISOString(),
			},
			binding: {
				id: binding.id,
				bindingName: binding.bindingName,
				cronExpression: binding.cronExpression,
				deploymentHost: binding.deploymentHost,
			},
		},
		200,
	);
});

const triggerCronRoute = createRoute({
	method: "post",
	path: "/{id}/crons/{bindingId}/trigger",
	request: {
		params: z.object({
			id: z.string(),
			bindingId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						execution: cronExecutionSchema,
					}),
				},
			},
			description: "Cron execution triggered manually",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Project or binding not found",
		},
	},
});

cronRoutes.openapi(triggerCronRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, bindingId } = c.req.param();

	const { organizationId } = await verifyProjectAccess(user.id, id);
	await assertOrganizationMember(user.id, organizationId);

	const binding = await db.query.projectCronBinding.findFirst({
		where: {
			id: bindingId,
			projectId: id,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Cron binding not found for this project",
		});
	}

	const execution = await triggerCronBinding(binding);

	return c.json(
		{
			execution: {
				id: execution.id,
				bindingName: execution.bindingName,
				cronExpression: execution.cronExpression,
				status: execution.status,
				durationMs: execution.durationMs,
				errorMessage: execution.errorMessage,
				scheduledTime: execution.scheduledTime.toISOString(),
				triggeredAt: execution.triggeredAt.toISOString(),
				completedAt: execution.completedAt?.toISOString() ?? null,
				createdAt: execution.createdAt.toISOString(),
			},
		},
		200,
	);
});

export default cronRoutes;
