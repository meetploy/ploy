import { randomUUID } from "node:crypto";

import { warn } from "@/utils/logger.js";

import {
	QUEUE_MAX_RETRY_DELAY_MS,
	readQueueDelivery,
	type QueueDeliveryFailure,
} from "@meetploy/shared";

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

/** Delivery attempts before a message is dead-lettered, as in production. */
export const QUEUE_MAX_ATTEMPTS = 3;
const QUEUE_VISIBILITY_TIMEOUT_SECONDS = 30;
const QUEUE_BATCH_SIZE = 10;
/** How long a delivery may run before it can count as abandoned, as in production. */
export const QUEUE_IN_FLIGHT_GRACE_SECONDS = 15 * 60;
export const QUEUE_ABANDONED_DELIVERY_ERROR =
	"Delivery abandoned: no handler result was recorded before the delivery lease expired";

/**
 * Backoff before redelivering a message whose push delivery failed, matching
 * the production broker: 1s, 2s, 4s… capped at 60s.
 */
export function queueDeliveryRetryDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** Math.max(attempt - 1, 0), 60_000);
}

/**
 * Backoff before redelivering a message a consumer handed back through
 * `/queue/retry`, matching the production broker: 2s, 4s, 8s… capped at 5min.
 */
export function queueConsumerRetryDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** Math.max(attempt, 0), 300_000);
}

function nowInSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

export type QueueFailureOutcome = "retry" | "dead_letter";

/**
 * The delay before redelivering a failed message: the one its handler asked
 * for, clamped to QUEUE_MAX_RETRY_DELAY_MS, or `backoffMs` otherwise.
 */
function requestedRetryDelayMs(requested: unknown, backoffMs: number): number {
	if (typeof requested !== "number" || !Number.isFinite(requested)) {
		return backoffMs;
	}
	return Math.min(Math.max(requested, 0), QUEUE_MAX_RETRY_DELAY_MS);
}

/**
 * Records a failed delivery of a message in `processing`: requeues it after
 * `retryDelayMs`, or dead-letters it once it has used all its attempts or its
 * handler asked for it (`deadLetter`). Returns `null` when the message is not
 * (or no longer) in this delivery.
 */
function recordQueueFailure(
	db: SqliteDatabase,
	failure: {
		messageId: string;
		deliveryId: string | null;
		attempt: number;
		error: string;
		retryDelayMs: number;
		deadLetter?: boolean;
	},
): QueueFailureOutcome | null {
	const now = nowInSeconds();
	if (failure.deadLetter || failure.attempt >= QUEUE_MAX_ATTEMPTS) {
		const result = db
			.prepare(
				`UPDATE queue_messages
				 SET status = 'dead_letter', delivery_id = NULL, last_error = ?, updated_at = ?
				 WHERE id = ? AND delivery_id IS ? AND status = 'processing'`,
			)
			.run(failure.error, now, failure.messageId, failure.deliveryId);
		return result.changes > 0 ? "dead_letter" : null;
	}

	const visibleAt = now + Math.ceil(failure.retryDelayMs / 1000);
	const result = db
		.prepare(
			`UPDATE queue_messages
			 SET status = 'pending', delivery_id = NULL, visible_at = ?, last_error = ?, updated_at = ?
			 WHERE id = ? AND delivery_id IS ? AND status = 'processing'`,
		)
		.run(visibleAt, failure.error, now, failure.messageId, failure.deliveryId);
	return result.changes > 0 ? "retry" : null;
}

function warnDeadLetter(
	queueName: string,
	messageId: string,
	attempt: number,
	error: string,
	requested = false,
): void {
	const when = requested
		? `at its handler's request on attempt ${String(attempt)}`
		: `after ${String(attempt)} attempts`;
	warn(
		`Queue ${queueName} dead-lettered message ${messageId} ${when}: ${error}`,
	);
}

/**
 * Returns deliveries that never recorded a result (the dev server stopped
 * mid-delivery, or a consumer never acked) to the queue once they are past
 * their visibility timeout and were claimed at least
 * QUEUE_IN_FLIGHT_GRACE_SECONDS ago, as the production broker does. They are
 * retried like a failed delivery, or dead-lettered after their last attempt.
 */
export function recoverAbandonedQueueMessages(
	db: SqliteDatabase,
	queueName: string,
): number {
	const now = nowInSeconds();
	const rows = db
		.prepare(
			`SELECT id, attempt, delivery_id
			 FROM queue_messages
			 WHERE queue_name = ? AND status = 'processing'
			   AND visible_at <= ? AND updated_at <= ?
			 ORDER BY visible_at ASC
			 LIMIT ?`,
		)
		.all(
			queueName,
			now,
			now - QUEUE_IN_FLIGHT_GRACE_SECONDS,
			QUEUE_BATCH_SIZE,
		) as Array<{ id: string; attempt: number; delivery_id: string | null }>;

	for (const row of rows) {
		const outcome = recordQueueFailure(db, {
			messageId: row.id,
			deliveryId: row.delivery_id,
			attempt: row.attempt,
			error: QUEUE_ABANDONED_DELIVERY_ERROR,
			retryDelayMs: queueDeliveryRetryDelayMs(row.attempt),
		});
		if (outcome === "dead_letter") {
			warnDeadLetter(
				queueName,
				row.id,
				row.attempt,
				QUEUE_ABANDONED_DELIVERY_ERROR,
			);
		}
	}
	return rows.length;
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
			const visibleAt = nowInSeconds() + delaySeconds;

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

			const now = nowInSeconds();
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
				maxMessages = QUEUE_BATCH_SIZE,
				visibilityTimeoutSeconds = QUEUE_VISIBILITY_TIMEOUT_SECONDS,
			} = body;

			recoverAbandonedQueueMessages(db, queueName);

			const now = nowInSeconds();
			const deliveryId = randomUUID();
			const newVisibleAt = now + visibilityTimeoutSeconds;

			const rows = db
				.prepare(
					`SELECT id, queue_name, payload, attempt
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

			const now = nowInSeconds();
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
				error?: string;
				retryDelayMs?: number;
				deadLetter?: boolean;
			} = await c.req.json();
			const { messageId, deliveryId } = body;

			const row = db
				.prepare(
					`SELECT queue_name, attempt
					 FROM queue_messages
					 WHERE id = ? AND delivery_id = ? AND status = 'processing'`,
				)
				.get(messageId, deliveryId) as
				| { queue_name: string; attempt: number }
				| undefined;

			const error = body.error ?? "Message processing failed";
			const deadLetter = body.deadLetter === true;
			const outcome = row
				? recordQueueFailure(db, {
						messageId,
						deliveryId,
						attempt: row.attempt,
						error,
						retryDelayMs: requestedRetryDelayMs(
							body.retryDelayMs,
							queueConsumerRetryDelayMs(row.attempt),
						),
						deadLetter,
					})
				: null;

			if (!row || !outcome) {
				return c.json(
					{ success: false, error: "Message not found or already processed" },
					404,
				);
			}

			if (outcome === "dead_letter") {
				warnDeadLetter(
					row.queue_name,
					messageId,
					row.attempt,
					error,
					deadLetter,
				);
			}

			return c.json({ success: true, outcome });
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
		retryHandler,
	};
}

export interface QueueProcessor {
	start: () => void;
	stop: () => void;
	/** Delivers every currently visible message once. */
	processOnce: () => Promise<void>;
}

export function createQueueProcessor(
	db: SqliteDatabase,
	queueBindings: Record<string, string>,
	workerUrl: string,
): QueueProcessor {
	let interval: ReturnType<typeof setInterval> | null = null;
	let running: Promise<void> | null = null;

	async function processQueues(): Promise<void> {
		for (const [bindingName, queueName] of Object.entries(queueBindings)) {
			await processQueue(bindingName, queueName);
		}
	}

	async function processQueue(
		bindingName: string,
		queueName: string,
	): Promise<void> {
		recoverAbandonedQueueMessages(db, queueName);

		const now = nowInSeconds();
		const deliveryId = randomUUID();

		const rows = db
			.prepare(
				`SELECT id, payload, attempt
				 FROM queue_messages
				 WHERE queue_name = ? AND status = 'pending' AND visible_at <= ?
				 ORDER BY visible_at ASC
				 LIMIT ?`,
			)
			.all(queueName, now, QUEUE_BATCH_SIZE) as Array<{
			id: string;
			payload: string;
			attempt: number;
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
		).run(deliveryId, now + QUEUE_VISIBILITY_TIMEOUT_SECONDS, now, ...ids);

		for (const row of rows) {
			const attempt = row.attempt + 1;
			let failure: QueueDeliveryFailure | null;
			try {
				const response = await fetch(workerUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Queue-Delivery": "true",
						"X-Ploy-Queue-Name": queueName,
						"X-Ploy-Queue-Binding": bindingName,
						"X-Ploy-Message-Id": row.id,
						"X-Ploy-Delivery-Id": deliveryId,
						"X-Ploy-Message-Attempt": String(attempt),
					},
					body: row.payload,
				});
				failure = await readQueueDelivery(response);
			} catch (err) {
				failure = { error: err instanceof Error ? err.message : String(err) };
			}

			if (failure === null) {
				db.prepare(
					`UPDATE queue_messages
					 SET status = 'acknowledged', updated_at = ?
					 WHERE id = ? AND delivery_id = ?`,
				).run(nowInSeconds(), row.id, deliveryId);
				continue;
			}

			const outcome = recordQueueFailure(db, {
				messageId: row.id,
				deliveryId,
				attempt,
				error: failure.error,
				retryDelayMs: requestedRetryDelayMs(
					failure.retryDelayMs,
					queueDeliveryRetryDelayMs(attempt),
				),
				deadLetter: failure.deadLetter,
			});
			if (outcome === "dead_letter") {
				warnDeadLetter(
					queueName,
					row.id,
					attempt,
					failure.error,
					failure.deadLetter,
				);
			}
		}
	}

	function processOnce(): Promise<void> {
		running ??= processQueues().finally(() => {
			running = null;
		});
		return running;
	}

	return {
		start() {
			if (interval) {
				return;
			}
			interval = setInterval(() => {
				processOnce().catch(() => {});
			}, 1000);
		},
		stop() {
			if (interval) {
				clearInterval(interval);
				interval = null;
			}
		},
		processOnce,
	};
}
