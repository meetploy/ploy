import { randomUUID } from "node:crypto";

import {
	getQueueBatchMaxItems,
	getQueueBatchMaxWaitMs,
	getQueueName,
	type QueueBindingValue,
} from "@/config/ploy-config.js";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export interface QueueMessage {
	id: string;
	queueName: string;
	payload: unknown;
	status: string;
	attempt: number;
	deliveryId: string | null;
	visibleAt: number;
	createdAt: number;
}

interface ReceivedQueueMessage {
	id: string;
	payload: unknown;
	attempt: number;
	deliveryId: string;
	availableAt: number;
}

interface QueueDeliveryPlan {
	deliveries: ReceivedQueueMessage[][];
	release: ReceivedQueueMessage[];
}

function buildQueueDeliveryPlan(
	messages: ReceivedQueueMessage[],
	options: { maxItems?: number; maxWaitMs?: number },
	nowMs = Date.now(),
): QueueDeliveryPlan {
	const deliveries: ReceivedQueueMessage[][] = [];
	const release: ReceivedQueueMessage[] = [];
	const isBatchingEnabled =
		options.maxItems !== undefined || options.maxWaitMs !== undefined;

	if (!isBatchingEnabled) {
		for (const message of messages) {
			deliveries.push([message]);
		}
		return { deliveries, release };
	}

	let nextIndex = 0;
	if (options.maxItems !== undefined) {
		while (messages.length - nextIndex >= options.maxItems) {
			deliveries.push(messages.slice(nextIndex, nextIndex + options.maxItems));
			nextIndex += options.maxItems;
		}
	}

	const remainingMessages = messages.slice(nextIndex);
	if (remainingMessages.length === 0) {
		return { deliveries, release };
	}

	const oldestAvailableAt =
		remainingMessages[0]?.availableAt ?? Math.floor(nowMs / 1000);
	const waitedMs = nowMs - oldestAvailableAt * 1000;

	if (options.maxWaitMs !== undefined && waitedMs >= options.maxWaitMs) {
		deliveries.push(remainingMessages);
	} else {
		release.push(...remainingMessages);
	}

	return { deliveries, release };
}

export function createQueueHandlers(db: SqliteDatabase) {
	const sendHandler = async (c: Context) => {
		try {
			const body: {
				queueName: string;
				payload: unknown;
				delaySeconds?: number;
			} = await c.req.json();
			const { queueName, payload, delaySeconds = 0 } = body;

			const id = randomUUID();
			const now = Math.floor(Date.now() / 1000);
			const visibleAt = now + delaySeconds;

			db.prepare(
				`INSERT INTO queue_messages (id, queue_name, payload, visible_at)
				 VALUES (?, ?, ?, ?)`,
			).run(id, queueName, JSON.stringify(payload), visibleAt);

			return c.json({ success: true, messageId: id });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const batchSendHandler = async (c: Context) => {
		try {
			const body: {
				queueName: string;
				messages: Array<{ payload: unknown; delaySeconds?: number }>;
			} = await c.req.json();
			const { queueName, messages } = body;

			const now = Math.floor(Date.now() / 1000);
			const messageIds: string[] = [];

			const insert = db.prepare(
				`INSERT INTO queue_messages (id, queue_name, payload, visible_at)
				 VALUES (?, ?, ?, ?)`,
			);

			const transaction = db.transaction(() => {
				for (const msg of messages) {
					const id = randomUUID();
					const visibleAt = now + (msg.delaySeconds ?? 0);
					insert.run(id, queueName, JSON.stringify(msg.payload), visibleAt);
					messageIds.push(id);
				}
			});

			transaction();
			return c.json({ success: true, messageIds });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const receiveHandler = async (c: Context) => {
		try {
			const body: {
				queueName: string;
				maxMessages?: number;
				visibilityTimeoutSeconds?: number;
			} = await c.req.json();
			const {
				queueName,
				maxMessages = 10,
				visibilityTimeoutSeconds = 30,
			} = body;

			const now = Math.floor(Date.now() / 1000);
			const deliveryId = randomUUID();
			const newVisibleAt = now + visibilityTimeoutSeconds;

			const rows = db
				.prepare(
					`SELECT id, queue_name, payload, attempt, visible_at
					 FROM queue_messages
					 WHERE queue_name = ? AND status = 'pending' AND visible_at <= ?
					 ORDER BY visible_at ASC
					 LIMIT ?`,
				)
				.all(queueName, now, maxMessages) as Array<{
				id: string;
				queue_name: string;
				payload: string;
				attempt: number;
				visible_at: number;
			}>;

			if (rows.length === 0) {
				return c.json({ success: true, messages: [] });
			}

			const ids = rows.map((r) => r.id);
			const placeholders = ids.map(() => "?").join(",");

			db.prepare(
				`UPDATE queue_messages
				 SET status = 'processing', delivery_id = ?, visible_at = ?, attempt = attempt + 1, updated_at = ?
				 WHERE id IN (${placeholders})`,
			).run(deliveryId, newVisibleAt, now, ...ids);

			const messages = rows.map((row) => ({
				id: row.id,
				payload: JSON.parse(row.payload) as unknown,
				attempt: row.attempt + 1,
				deliveryId,
				availableAt: row.visible_at,
			}));

			return c.json({ success: true, messages });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, messages: [], error: message }, 500);
		}
	};

	const ackHandler = async (c: Context) => {
		try {
			const body: {
				messageId: string;
				deliveryId: string;
			} = await c.req.json();
			const { messageId, deliveryId } = body;

			const now = Math.floor(Date.now() / 1000);
			const result = db
				.prepare(
					`UPDATE queue_messages
					 SET status = 'acknowledged', updated_at = ?
					 WHERE id = ? AND delivery_id = ?`,
				)
				.run(now, messageId, deliveryId);

			if (result.changes === 0) {
				return c.json(
					{ success: false, error: "Message not found or already processed" },
					404,
				);
			}

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const retryHandler = async (c: Context) => {
		try {
			const body: {
				messageId: string;
				deliveryId: string;
			} = await c.req.json();
			const { messageId, deliveryId } = body;

			const now = Math.floor(Date.now() / 1000);
			const backoffSeconds = 5;

			const result = db
				.prepare(
					`UPDATE queue_messages
					 SET status = 'pending', delivery_id = NULL, visible_at = ?, updated_at = ?
					 WHERE id = ? AND delivery_id = ?`,
				)
				.run(now + backoffSeconds, now, messageId, deliveryId);

			if (result.changes === 0) {
				return c.json(
					{ success: false, error: "Message not found or already processed" },
					404,
				);
			}

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const releaseHandler = async (c: Context) => {
		try {
			const body: {
				messageId: string;
				deliveryId: string;
				availableAt: number;
			} = await c.req.json();
			const { messageId, deliveryId, availableAt } = body;

			const now = Math.floor(Date.now() / 1000);

			const result = db
				.prepare(
					`UPDATE queue_messages
					 SET status = 'pending', delivery_id = NULL, visible_at = ?, attempt = MAX(attempt - 1, 0), updated_at = ?
					 WHERE id = ? AND delivery_id = ?`,
				)
				.run(availableAt, now, messageId, deliveryId);

			if (result.changes === 0) {
				return c.json(
					{ success: false, error: "Message not found or already processed" },
					404,
				);
			}

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	return {
		sendHandler,
		batchSendHandler,
		receiveHandler,
		ackHandler,
		releaseHandler,
		retryHandler,
	};
}

export interface QueueProcessor {
	start: () => void;
	stop: () => void;
}

export function createQueueProcessor(
	db: SqliteDatabase,
	queueBindings: Record<string, QueueBindingValue>,
	workerUrl: string,
): QueueProcessor {
	let interval: ReturnType<typeof setInterval> | null = null;

	async function processQueues(): Promise<void> {
		for (const [bindingName, value] of Object.entries(queueBindings)) {
			await processQueue(bindingName, value);
		}
	}

	async function processQueue(
		bindingName: string,
		value: QueueBindingValue,
	): Promise<void> {
		const queueName = getQueueName(value);
		const maxItems = getQueueBatchMaxItems(value);
		const maxWaitMs = getQueueBatchMaxWaitMs(value);
		const now = Math.floor(Date.now() / 1000);
		const deliveryId = randomUUID();
		const visibilityTimeout = 30;

		const rows = db
			.prepare(
				`SELECT id, payload, attempt, visible_at
				 FROM queue_messages
				 WHERE queue_name = ? AND status = 'pending' AND visible_at <= ?
				 ORDER BY visible_at ASC
				 LIMIT 10`,
			)
			.all(queueName, now) as Array<{
			id: string;
			payload: string;
			attempt: number;
			visible_at: number;
		}>;

		if (rows.length === 0) {
			return;
		}

		const ids = rows.map((r) => r.id);
		const placeholders = ids.map(() => "?").join(",");

		db.prepare(
			`UPDATE queue_messages
			 SET status = 'processing', delivery_id = ?, visible_at = ?, attempt = attempt + 1, updated_at = ?
			 WHERE id IN (${placeholders})`,
		).run(deliveryId, now + visibilityTimeout, now, ...ids);

		const messages: ReceivedQueueMessage[] = rows.map((row) => ({
			id: row.id,
			payload: JSON.parse(row.payload) as unknown,
			attempt: row.attempt + 1,
			deliveryId,
			availableAt: row.visible_at,
		}));
		const plan = buildQueueDeliveryPlan(messages, { maxItems, maxWaitMs });

		for (const message of plan.release) {
			db.prepare(
				`UPDATE queue_messages
				 SET status = 'pending', delivery_id = NULL, visible_at = ?, attempt = MAX(attempt - 1, 0), updated_at = ?
				 WHERE id = ? AND delivery_id = ?`,
			).run(message.availableAt, now, message.id, deliveryId);
		}

		for (const batch of plan.deliveries) {
			try {
				const response = await fetch(workerUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Queue-Delivery": "true",
						"X-Ploy-Queue-Name": queueName,
						"X-Ploy-Queue-Binding": bindingName,
						"X-Ploy-Message-Id": batch.length === 1 ? (batch[0]?.id ?? "") : "",
						"X-Ploy-Delivery-Id": deliveryId,
						"X-Ploy-Message-Attempt":
							batch.length === 1 ? String(batch[0]?.attempt ?? 1) : "1",
					},
					body: JSON.stringify(
						batch.length === 1
							? batch[0]?.payload
							: {
									queueName,
									messages: batch.map((message) => ({
										id: message.id,
										payload: message.payload,
										attempt: message.attempt,
										timestamp: Date.now(),
									})),
								},
					),
				});

				if (response.ok) {
					for (const message of batch) {
						db.prepare(
							`UPDATE queue_messages SET status = 'acknowledged', updated_at = ? WHERE id = ?`,
						).run(now, message.id);
					}
				} else {
					for (const message of batch) {
						db.prepare(
							`UPDATE queue_messages
							 SET status = 'pending', delivery_id = NULL, visible_at = ?, updated_at = ?
							 WHERE id = ?`,
						).run(now + 5, now, message.id);
					}
				}
			} catch {
				for (const message of batch) {
					db.prepare(
						`UPDATE queue_messages
						 SET status = 'pending', delivery_id = NULL, visible_at = ?, updated_at = ?
						 WHERE id = ?`,
					).run(now + 5, now, message.id);
				}
			}
		}
	}

	return {
		start() {
			if (interval) {
				return;
			}
			interval = setInterval(() => {
				processQueues().catch(() => {});
			}, 1000);
		},
		stop() {
			if (interval) {
				clearInterval(interval);
				interval = null;
			}
		},
	};
}
