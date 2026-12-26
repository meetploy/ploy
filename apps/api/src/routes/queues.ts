import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, MessageStatus, ProjectStatus } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

const queueRoutes = new OpenAPIHono<ServerTypes>();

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

// List queue bindings for a project
const listQueueBindingsRoute = createRoute({
	method: "get",
	path: "/{id}/queue-bindings",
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
								queueId: z.string(),
								queueName: z.string(),
								maxAttempts: z.number(),
								visibilityTimeoutSeconds: z.number(),
							}),
						),
					}),
				},
			},
			description: "List of queue bindings for the project",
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

queueRoutes.openapi(listQueueBindingsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();

	await verifyProjectAccess(user.id, id);

	// Get all queue bindings for this project with queue info
	const bindings = await db.query.projectQueueBinding.findMany({
		where: {
			projectId: id,
		},
		with: {
			queue: true,
		},
	});

	return c.json(
		{
			bindings: bindings.map((b) => ({
				id: b.id,
				bindingName: b.bindingName,
				queueId: b.queueId,
				queueName: b.queue?.name ?? "unknown",
				maxAttempts: b.queue?.maxAttempts ?? 3,
				visibilityTimeoutSeconds: b.queue?.visibilityTimeoutSeconds ?? 30,
			})),
		},
		200,
	);
});

// Get queue metrics
const getQueueMetricsRoute = createRoute({
	method: "get",
	path: "/{id}/queues/{queueId}/metrics",
	request: {
		params: z.object({
			id: z.string(),
			queueId: z.string(),
		}),
		query: z.object({
			timeRange: z.enum(["1h", "24h", "7d", "30d"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						queueId: z.string(),
						queueName: z.string(),
						metrics: z.object({
							pending: z.number(),
							processing: z.number(),
							acknowledged: z.number(),
							failed: z.number(),
							deadLetter: z.number(),
							total: z.number(),
						}),
					}),
				},
			},
			description: "Queue metrics",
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
			description: "Project or queue not found",
		},
	},
});

queueRoutes.openapi(getQueueMetricsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, queueId } = c.req.param();

	await verifyProjectAccess(user.id, id);

	// Verify the queue binding exists for this project
	const binding = await db.query.projectQueueBinding.findFirst({
		where: {
			projectId: id,
			queueId,
		},
		with: {
			queue: true,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Queue binding not found for this project",
		});
	}

	// Get message counts by status
	const allMessages = await db.query.queueMessage.findMany({
		where: {
			queueId,
		},
	});

	const metrics = {
		pending: 0,
		processing: 0,
		acknowledged: 0,
		failed: 0,
		deadLetter: 0,
		total: allMessages.length,
	};

	for (const msg of allMessages) {
		switch (msg.status) {
			case MessageStatus.PENDING:
				metrics.pending++;
				break;
			case MessageStatus.PROCESSING:
				metrics.processing++;
				break;
			case MessageStatus.ACKNOWLEDGED:
				metrics.acknowledged++;
				break;
			case MessageStatus.FAILED:
				metrics.failed++;
				break;
			case MessageStatus.DEAD_LETTER:
				metrics.deadLetter++;
				break;
		}
	}

	return c.json(
		{
			queueId,
			queueName: binding.queue?.name ?? "unknown",
			metrics,
		},
		200,
	);
});

// Get queue messages (paginated)
const getQueueMessagesRoute = createRoute({
	method: "get",
	path: "/{id}/queues/{queueId}/messages",
	request: {
		params: z.object({
			id: z.string(),
			queueId: z.string(),
		}),
		query: z.object({
			status: z
				.enum([
					"pending",
					"processing",
					"acknowledged",
					"failed",
					"dead_letter",
				])
				.optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						messages: z.array(
							z.object({
								id: z.string(),
								status: z.string(),
								payload: z.any(),
								attempt: z.number(),
								lastError: z.string().nullable(),
								createdAt: z.string(),
								visibleAt: z.string(),
							}),
						),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "Queue messages",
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
			description: "Project or queue not found",
		},
	},
});

queueRoutes.openapi(getQueueMessagesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, queueId } = c.req.param();
	const { status, limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(Math.max(1, parseInt(limitStr ?? "50", 10)), 100);
	const offset = Math.max(0, parseInt(offsetStr ?? "0", 10));

	await verifyProjectAccess(user.id, id);

	// Verify the queue binding exists for this project
	const binding = await db.query.projectQueueBinding.findFirst({
		where: {
			projectId: id,
			queueId,
		},
	});

	if (!binding) {
		throw new HTTPException(404, {
			message: "Queue binding not found for this project",
		});
	}

	// Build where clause
	const statusMap: Record<string, MessageStatus> = {
		pending: MessageStatus.PENDING,
		processing: MessageStatus.PROCESSING,
		acknowledged: MessageStatus.ACKNOWLEDGED,
		failed: MessageStatus.FAILED,
		dead_letter: MessageStatus.DEAD_LETTER,
	};

	const whereClause: { queueId: string; status?: { eq: MessageStatus } } = {
		queueId,
	};

	if (status && statusMap[status]) {
		whereClause.status = { eq: statusMap[status] };
	}

	// Get messages
	const messages = await db.query.queueMessage.findMany({
		where: whereClause,
		limit,
		offset,
		orderBy: (queueMessage, { desc }) => [
			desc(queueMessage.createdAt),
			desc(queueMessage.id),
		],
	});

	// Get total count
	const allMessages = await db.query.queueMessage.findMany({
		where: whereClause,
	});

	return c.json(
		{
			messages: messages.map((m) => ({
				id: m.id,
				status: m.status,
				payload: m.payload,
				attempt: m.attempt,
				lastError: m.lastError,
				createdAt: m.createdAt.toISOString(),
				visibleAt: m.visibleAt.toISOString(),
			})),
			total: allMessages.length,
			limit,
			offset,
		},
		200,
	);
});

export default queueRoutes;
