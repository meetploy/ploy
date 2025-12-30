import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, ProjectStatus, QueueMessageStatus } from "@ploy/db";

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

const queue = new OpenAPIHono<ServerTypes>();

const QUEUE_SERVICE_URL =
	process.env.QUEUE_SERVICE_URL || "http://localhost:4005";

// List messages for a project
const listMessagesRoute = createRoute({
	method: "get",
	path: "/{id}/queue/messages",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			queueName: z.string().optional(),
			status: z.nativeEnum(QueueMessageStatus).optional(),
			limit: z.coerce.number().default(50),
			offset: z.coerce.number().default(0),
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
								queueName: z.string(),
								payload: z.unknown(),
								status: z.string(),
								attempt: z.number(),
								maxAttempts: z.number(),
								lastError: z.string().nullable(),
								createdAt: z.string(),
								visibleAt: z.string(),
							}),
						),
						total: z.number(),
					}),
				},
			},
			description: "List of messages",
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

queue.openapi(listMessagesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	const { queueName, status, limit, offset } = c.req.valid("query");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const url = new URL(`${QUEUE_SERVICE_URL}/queue/projects/${id}/messages`);
	if (queueName) {
		url.searchParams.set("queueName", queueName);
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

// Get message details
const getMessageRoute = createRoute({
	method: "get",
	path: "/{id}/queue/messages/{messageId}",
	request: {
		params: z.object({
			id: z.string(),
			messageId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.object({
							id: z.string(),
							queueName: z.string(),
							payload: z.unknown(),
							status: z.string(),
							attempt: z.number(),
							maxAttempts: z.number(),
							lastError: z.string().nullable(),
							createdAt: z.string(),
							visibleAt: z.string(),
						}),
						deliveries: z.array(
							z.object({
								id: z.string(),
								attempt: z.number(),
								success: z.boolean().nullable(),
								durationMs: z.number().nullable(),
								errorMessage: z.string().nullable(),
								createdAt: z.string(),
							}),
						),
					}),
				},
			},
			description: "Message details",
		},
	},
});

queue.openapi(getMessageRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, messageId } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/queue/projects/${id}/messages/${messageId}`,
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Retry a failed message
const retryMessageRoute = createRoute({
	method: "post",
	path: "/{id}/queue/messages/{messageId}/retry",
	request: {
		params: z.object({
			id: z.string(),
			messageId: z.string(),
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
			description: "Message retried",
		},
	},
});

queue.openapi(retryMessageRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, messageId } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/queue/projects/${id}/messages/${messageId}/retry`,
		{ method: "POST" },
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// List dead letter messages
const listDeadLetterRoute = createRoute({
	method: "get",
	path: "/{id}/queue/dead-letter",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			limit: z.coerce.number().default(50),
			offset: z.coerce.number().default(0),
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
								queueName: z.string(),
								payload: z.unknown(),
								attempt: z.number(),
								lastError: z.string().nullable(),
								deadLetteredAt: z.string().nullable(),
								createdAt: z.string(),
							}),
						),
						total: z.number(),
					}),
				},
			},
			description: "Dead letter messages",
		},
	},
});

queue.openapi(listDeadLetterRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	const { limit, offset } = c.req.valid("query");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const url = new URL(`${QUEUE_SERVICE_URL}/queue/projects/${id}/dead-letter`);
	url.searchParams.set("limit", limit.toString());
	url.searchParams.set("offset", offset.toString());

	const response = await fetch(url.toString());
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Requeue dead letter message
const requeueDeadLetterRoute = createRoute({
	method: "post",
	path: "/{id}/queue/dead-letter/{messageId}/requeue",
	request: {
		params: z.object({
			id: z.string(),
			messageId: z.string(),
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
			description: "Message requeued",
		},
	},
});

queue.openapi(requeueDeadLetterRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, messageId } = c.req.valid("param");

	const { project } = await verifyProjectAccess(user.id, id);

	if (!project.usesQueue) {
		throw new HTTPException(400, {
			message: "Queue is not enabled for this project",
		});
	}

	const response = await fetch(
		`${QUEUE_SERVICE_URL}/queue/projects/${id}/dead-letter/${messageId}/requeue`,
		{ method: "POST" },
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

// Get queue statistics
const getQueueStatsRoute = createRoute({
	method: "get",
	path: "/{id}/queue/stats",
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
						queues: z.array(
							z.object({
								queueName: z.string(),
								pending: z.number(),
								processing: z.number(),
								acknowledged: z.number(),
								failed: z.number(),
								deadLetter: z.number(),
							}),
						),
						totals: z.object({
							pending: z.number(),
							processing: z.number(),
							acknowledged: z.number(),
							failed: z.number(),
							deadLetter: z.number(),
						}),
					}),
				},
			},
			description: "Queue statistics",
		},
	},
});

queue.openapi(getQueueStatsRoute, async (c) => {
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
		`${QUEUE_SERVICE_URL}/queue/projects/${id}/stats`,
	);
	if (!response.ok) {
		const errorText = await response.text();
		throw new HTTPException(response.status as any, { message: errorText });
	}

	return c.json(await response.json());
});

export default queue;
