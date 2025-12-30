import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, eq, QueueMessageStatus, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ServerTypes } from "@/types.js";

export const queueRoutes = new OpenAPIHono<ServerTypes>();

// Send a message to a queue
const sendMessageRoute = createRoute({
	method: "post",
	path: "/send",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						queueName: z.string(),
						payload: z.unknown(),
						delaySeconds: z.number().optional(),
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
						messageId: z.string(),
					}),
				},
			},
			description: "Message sent successfully",
		},
	},
});

queueRoutes.openapi(sendMessageRoute, async (c) => {
	const { projectId, queueName, payload, delaySeconds } = c.req.valid("json");

	const visibleAt = delaySeconds
		? new Date(Date.now() + delaySeconds * 1000)
		: new Date();

	const [message] = await db
		.insert(tables.queueMessage)
		.values({
			projectId,
			queueName,
			payload,
			visibleAt,
			status: QueueMessageStatus.PENDING,
		})
		.returning();

	logger.info("Message sent to queue", {
		messageId: message.id,
		projectId,
		queueName,
	});

	return c.json({ messageId: message.id });
});

// Send batch of messages
const sendBatchRoute = createRoute({
	method: "post",
	path: "/send-batch",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						queueName: z.string(),
						messages: z.array(
							z.object({
								payload: z.unknown(),
								delaySeconds: z.number().optional(),
							}),
						),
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
						messageIds: z.array(z.string()),
					}),
				},
			},
			description: "Messages sent successfully",
		},
	},
});

queueRoutes.openapi(sendBatchRoute, async (c) => {
	const { projectId, queueName, messages } = c.req.valid("json");

	const now = Date.now();
	const values = messages.map((msg) => ({
		projectId,
		queueName,
		payload: msg.payload,
		visibleAt: msg.delaySeconds
			? new Date(now + msg.delaySeconds * 1000)
			: new Date(),
		status: QueueMessageStatus.PENDING as const,
	}));

	const inserted = await db
		.insert(tables.queueMessage)
		.values(values)
		.returning();

	logger.info("Batch messages sent to queue", {
		count: inserted.length,
		projectId,
		queueName,
	});

	return c.json({ messageIds: inserted.map((m) => m.id) });
});

// List messages for a project (for UI)
const listMessagesRoute = createRoute({
	method: "get",
	path: "/projects/{projectId}/messages",
	request: {
		params: z.object({
			projectId: z.string(),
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
	},
});

queueRoutes.openapi(listMessagesRoute, async (c) => {
	const { projectId } = c.req.valid("param");
	const { queueName, status, limit, offset } = c.req.valid("query");

	const where: Record<string, unknown> = { projectId: { eq: projectId } };
	if (queueName) {
		where.queueName = { eq: queueName };
	}
	if (status) {
		where.status = { eq: status };
	}

	const messages = await db.query.queueMessage.findMany({
		where,
		limit,
		offset,
		orderBy: (t, { desc }) => [desc(t.createdAt)],
	});

	// Get total count
	const allMessages = await db.query.queueMessage.findMany({
		where,
	});

	return c.json({
		messages: messages.map((m) => ({
			id: m.id,
			queueName: m.queueName,
			payload: m.payload,
			status: m.status,
			attempt: m.attempt,
			maxAttempts: m.maxAttempts,
			lastError: m.lastError,
			createdAt: m.createdAt.toISOString(),
			visibleAt: m.visibleAt.toISOString(),
		})),
		total: allMessages.length,
	});
});

// Get message details with delivery history
const getMessageRoute = createRoute({
	method: "get",
	path: "/projects/{projectId}/messages/{messageId}",
	request: {
		params: z.object({
			projectId: z.string(),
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

queueRoutes.openapi(getMessageRoute, async (c) => {
	const { projectId, messageId } = c.req.valid("param");

	const message = await db.query.queueMessage.findFirst({
		where: {
			id: { eq: messageId },
			projectId: { eq: projectId },
		},
		with: {
			deliveries: {
				orderBy: (t, { desc }) => [desc(t.createdAt)],
			},
		},
	});

	if (!message) {
		throw new HTTPException(404, { message: "Message not found" });
	}

	return c.json({
		message: {
			id: message.id,
			queueName: message.queueName,
			payload: message.payload,
			status: message.status,
			attempt: message.attempt,
			maxAttempts: message.maxAttempts,
			lastError: message.lastError,
			createdAt: message.createdAt.toISOString(),
			visibleAt: message.visibleAt.toISOString(),
		},
		deliveries: message.deliveries.map((d) => ({
			id: d.id,
			attempt: d.attempt,
			success: d.success,
			durationMs: d.durationMs,
			errorMessage: d.errorMessage,
			createdAt: d.createdAt.toISOString(),
		})),
	});
});

// Retry a failed message
const retryMessageRoute = createRoute({
	method: "post",
	path: "/projects/{projectId}/messages/{messageId}/retry",
	request: {
		params: z.object({
			projectId: z.string(),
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

queueRoutes.openapi(retryMessageRoute, async (c) => {
	const { projectId, messageId } = c.req.valid("param");

	const message = await db.query.queueMessage.findFirst({
		where: {
			id: { eq: messageId },
			projectId: { eq: projectId },
		},
	});

	if (!message) {
		throw new HTTPException(404, { message: "Message not found" });
	}

	await db
		.update(tables.queueMessage)
		.set({
			status: QueueMessageStatus.PENDING,
			visibleAt: new Date(),
			attempt: 0,
			lastError: null,
		})
		.where(eq(tables.queueMessage.id, messageId));

	logger.info("Message retried", { messageId, projectId });

	return c.json({ success: true });
});

// List dead letter messages
const listDeadLetterRoute = createRoute({
	method: "get",
	path: "/projects/{projectId}/dead-letter",
	request: {
		params: z.object({
			projectId: z.string(),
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

queueRoutes.openapi(listDeadLetterRoute, async (c) => {
	const { projectId } = c.req.valid("param");
	const { limit, offset } = c.req.valid("query");

	const messages = await db.query.queueMessage.findMany({
		where: {
			projectId: { eq: projectId },
			status: { eq: QueueMessageStatus.DEAD_LETTER },
		},
		limit,
		offset,
		orderBy: (t, { desc }) => [desc(t.deadLetteredAt)],
	});

	const allMessages = await db.query.queueMessage.findMany({
		where: {
			projectId: { eq: projectId },
			status: { eq: QueueMessageStatus.DEAD_LETTER },
		},
	});

	return c.json({
		messages: messages.map((m) => ({
			id: m.id,
			queueName: m.queueName,
			payload: m.payload,
			attempt: m.attempt,
			lastError: m.lastError,
			deadLetteredAt: m.deadLetteredAt?.toISOString() ?? null,
			createdAt: m.createdAt.toISOString(),
		})),
		total: allMessages.length,
	});
});

// Requeue a dead letter message
const requeueDeadLetterRoute = createRoute({
	method: "post",
	path: "/projects/{projectId}/dead-letter/{messageId}/requeue",
	request: {
		params: z.object({
			projectId: z.string(),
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

queueRoutes.openapi(requeueDeadLetterRoute, async (c) => {
	const { projectId, messageId } = c.req.valid("param");

	const message = await db.query.queueMessage.findFirst({
		where: {
			id: { eq: messageId },
			projectId: { eq: projectId },
			status: { eq: QueueMessageStatus.DEAD_LETTER },
		},
	});

	if (!message) {
		throw new HTTPException(404, { message: "Dead letter message not found" });
	}

	await db
		.update(tables.queueMessage)
		.set({
			status: QueueMessageStatus.PENDING,
			visibleAt: new Date(),
			attempt: 0,
			lastError: null,
			deadLetteredAt: null,
		})
		.where(eq(tables.queueMessage.id, messageId));

	logger.info("Dead letter message requeued", { messageId, projectId });

	return c.json({ success: true });
});

// Get queue statistics
const getStatsRoute = createRoute({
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

queueRoutes.openapi(getStatsRoute, async (c) => {
	const { projectId } = c.req.valid("param");

	const messages = await db.query.queueMessage.findMany({
		where: {
			projectId: { eq: projectId },
		},
	});

	// Group by queue and status
	const queueStats = new Map<
		string,
		{
			pending: number;
			processing: number;
			acknowledged: number;
			failed: number;
			deadLetter: number;
		}
	>();

	const totals = {
		pending: 0,
		processing: 0,
		acknowledged: 0,
		failed: 0,
		deadLetter: 0,
	};

	for (const msg of messages) {
		if (!queueStats.has(msg.queueName)) {
			queueStats.set(msg.queueName, {
				pending: 0,
				processing: 0,
				acknowledged: 0,
				failed: 0,
				deadLetter: 0,
			});
		}

		const stats = queueStats.get(msg.queueName)!;
		switch (msg.status) {
			case QueueMessageStatus.PENDING:
				stats.pending++;
				totals.pending++;
				break;
			case QueueMessageStatus.PROCESSING:
				stats.processing++;
				totals.processing++;
				break;
			case QueueMessageStatus.ACKNOWLEDGED:
				stats.acknowledged++;
				totals.acknowledged++;
				break;
			case QueueMessageStatus.FAILED:
				stats.failed++;
				totals.failed++;
				break;
			case QueueMessageStatus.DEAD_LETTER:
				stats.deadLetter++;
				totals.deadLetter++;
				break;
		}
	}

	return c.json({
		queues: Array.from(queueStats.entries()).map(([queueName, stats]) => ({
			queueName,
			...stats,
		})),
		totals,
	});
});
