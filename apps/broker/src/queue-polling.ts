import { eq, sql, type SQL } from "drizzle-orm";

import { db, MessageStatus, tables } from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { handlerInternalFetch, startPollingLoop } from "@meetploy/tools";

import { activeScopeSql, INACTIVE_SCOPE_ERROR } from "./active-scope.js";
import { jobConcurrencySql, usageHeldSql } from "./admission.js";
import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";

const QUEUE_POLL_INTERVAL = Number(process.env.QUEUE_POLL_INTERVAL) || 1000;
const QUEUE_POLL_BATCH_SIZE = Math.max(
	1,
	Number(process.env.QUEUE_POLL_BATCH_SIZE) || 100,
);

let isShuttingDown = false;

interface ClaimedQueueMessage {
	id: string;
	createdAt: Date | string;
	attempt: number;
	payload: unknown;
	deploymentHost: string | null;
	queueId: string;
	sourceProjectId: string | null;
	sourceDeploymentId: string | null;
	queueName: string;
	maxAttempts: number;
	visibilityTimeoutSeconds: number;
}

// How many visible messages one claim considers when spreading the batch over
// projects. Messages of projects already at their concurrency cap are skipped
// before this limit applies, so one project's backlog cannot fill it.
const QUEUE_CLAIM_SCAN_SIZE = QUEUE_POLL_BATCH_SIZE * 10;

/**
 * Claims the next batch of visible messages. Messages of a deleted project or
 * organization are dead-lettered in the same statement instead of being
 * claimed, so they are never delivered.
 *
 * Every message of a project runs on the handler pod that owns its host, so
 * each project may have only its plan's number of messages in flight, and the
 * batch takes the oldest messages of each project up to its free slots rather
 * than the oldest messages overall. Messages over the cap stay pending.
 */
export async function claimPendingQueueMessages(): Promise<
	ClaimedQueueMessage[]
> {
	const scopeKey = (alias: SQL) =>
		sql`coalesce(${alias}.source_project_id, ${alias}.queue_id)`;
	const active = activeScopeSql(
		sql`candidate_queue.organization_id`,
		sql`qm.source_project_id`,
	);
	const activeForHold = activeScopeSql(
		sql`candidate_queue.organization_id`,
		sql`qm.source_project_id`,
	);

	return await db.transaction(async (tx) => {
		const result = await tx.execute(sql`
			WITH in_flight AS MATERIALIZED (
				SELECT ${scopeKey(sql`p`)} AS scope_key, count(*)::int AS n
				FROM ${tables.queueMessage} p
				WHERE p.status = ${MessageStatus.PROCESSING}
					AND p.visible_at > NOW()
				GROUP BY 1
			), candidates AS MATERIALIZED (
				SELECT
					qm.id,
					qm.visible_at,
					${scopeKey(sql`qm`)} AS scope_key,
					${jobConcurrencySql("queue", sql`candidate_org.plan`)} - coalesce(in_flight.n, 0) AS slots,
					${active} AS active
				FROM ${tables.queueMessage} qm
				LEFT JOIN ${tables.queue} candidate_queue
					ON candidate_queue.id = qm.queue_id
				LEFT JOIN ${tables.organization} candidate_org
					ON candidate_org.id = candidate_queue.organization_id
				LEFT JOIN in_flight ON in_flight.scope_key = ${scopeKey(sql`qm`)}
				WHERE qm.status = ${MessageStatus.PENDING}
					AND qm.visible_at <= NOW()
					AND coalesce(in_flight.n, 0) < ${jobConcurrencySql("queue", sql`candidate_org.plan`)}
					AND NOT (${usageHeldSql(sql`candidate_org.usage_limited_at`)} AND ${activeForHold})
				ORDER BY qm.visible_at
				LIMIT ${QUEUE_CLAIM_SCAN_SIZE}
			), admitted AS (
				SELECT id, active FROM (
					SELECT
						candidates.*,
						row_number() OVER (
							PARTITION BY scope_key ORDER BY visible_at
						) AS rn
					FROM candidates
				) ranked
				WHERE NOT active OR rn <= slots
			), claimed AS MATERIALIZED (
				SELECT ${tables.queueMessage.id} AS id, admitted.active
				FROM ${tables.queueMessage}
				JOIN admitted ON admitted.id = ${tables.queueMessage.id}
				WHERE ${tables.queueMessage.status} = ${MessageStatus.PENDING}
				ORDER BY ${tables.queueMessage.visibleAt}
				FOR UPDATE OF ${tables.queueMessage} SKIP LOCKED
				LIMIT ${QUEUE_POLL_BATCH_SIZE}
			), dead_lettered AS (
				UPDATE ${tables.queueMessage}
				SET
					status = ${MessageStatus.DEAD_LETTER},
					dead_lettered_at = NOW(),
					last_error = ${INACTIVE_SCOPE_ERROR},
					updated_at = NOW()
				FROM claimed
				WHERE ${tables.queueMessage.id} = claimed.id
					AND NOT claimed.active
			)
			UPDATE ${tables.queueMessage}
			SET
				status = ${MessageStatus.PROCESSING},
				attempt = ${tables.queueMessage.attempt} + 1,
				visible_at = NOW() + MAKE_INTERVAL(
					secs => COALESCE(${tables.queue.visibilityTimeoutSeconds}, 30)
				),
				updated_at = NOW()
			FROM claimed, ${tables.queue}
			WHERE ${tables.queueMessage.id} = claimed.id
				AND claimed.active
				AND ${tables.queue.id} = ${tables.queueMessage.queueId}
			RETURNING
				${tables.queueMessage.id} AS "id",
				${tables.queueMessage.createdAt} AS "createdAt",
				${tables.queueMessage.attempt} AS "attempt",
				${tables.queueMessage.payload} AS "payload",
				${tables.queueMessage.deploymentHost} AS "deploymentHost",
				${tables.queueMessage.queueId} AS "queueId",
				${tables.queueMessage.sourceProjectId} AS "sourceProjectId",
				${tables.queueMessage.sourceDeploymentId} AS "sourceDeploymentId",
				${tables.queue.name} AS "queueName",
				${tables.queue.maxAttempts} AS "maxAttempts",
				${tables.queue.visibilityTimeoutSeconds} AS "visibilityTimeoutSeconds"
		`);

		return result.rows as unknown as ClaimedQueueMessage[];
	});
}

async function processQueueMessage(
	message: ClaimedQueueMessage,
): Promise<void> {
	const createdAt =
		message.createdAt instanceof Date
			? message.createdAt
			: new Date(message.createdAt);

	if (!message.deploymentHost) {
		logger.warn("Queue message missing deploymentHost, skipping", {
			messageId: message.id,
		});
		// Mark as dead-lettered since we can't process it
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.DEAD_LETTER,
				deadLetteredAt: new Date(),
				lastError: "Missing deployment host",
			})
			.where(eq(tables.queueMessage.id, message.id));
		return;
	}

	const maxAttempts = message.maxAttempts;

	try {
		// Call the handler to deliver the message
		const response = await handlerInternalFetch(
			message.deploymentHost,
			"/_ploy/queue/message",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Queue-Message": message.id,
					"X-Ploy-Queue-Name": message.queueName,
					"X-Ploy-Host": message.deploymentHost,
					...buildTrustedDeploymentHeaders(message),
				},
				body: JSON.stringify({
					payload: message.payload,
					attempt: message.attempt,
					timestamp: createdAt.toISOString(),
				}),
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Handler returned ${response.status}: ${errorText}`);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Message processing failed");
		}

		// Message processed successfully - mark as acknowledged
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			})
			.where(eq(tables.queueMessage.id, message.id));

		logger.info("Queue message processed", {
			messageId: message.id,
			queueName: message.queueName,
		});
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		logger.error("Queue message processing error", {
			messageId: message.id,
			error: errorMessage,
		});

		// Check if we should retry or dead-letter
		const currentAttempt = message.attempt;
		if (currentAttempt >= maxAttempts) {
			// Max attempts reached - dead letter
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.DEAD_LETTER,
					deadLetteredAt: new Date(),
					lastError: errorMessage,
				})
				.where(eq(tables.queueMessage.id, message.id));
		} else {
			// Retry with exponential backoff
			const backoffMs = Math.min(1000 * Math.pow(2, currentAttempt - 1), 60000);
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.PENDING,
					visibleAt: new Date(Date.now() + backoffMs),
					lastError: errorMessage,
				})
				.where(eq(tables.queueMessage.id, message.id));
		}
	}
}

async function pollQueueMessages(): Promise<void> {
	// Stop polling during shutdown
	if (isShuttingDown) {
		return;
	}

	const pendingMessages = await claimPendingQueueMessages();

	for (const message of pendingMessages) {
		// Don't start new messages during shutdown
		if (isShuttingDown) {
			break;
		}

		// Process each message (don't await to allow parallel processing)
		processQueueMessage(message).catch((error) => {
			logger.error("Unexpected error processing queue message", {
				messageId: message.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}
}

export function startQueuePolling(): () => Promise<void> {
	const loop = startPollingLoop({
		name: "queue-messages",
		intervalMs: QUEUE_POLL_INTERVAL,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "poll-queue-messages" },
				pollQueueMessages,
			),
		context: { batchSize: QUEUE_POLL_BATCH_SIZE },
	});

	// Return cleanup function for graceful shutdown
	return async () => {
		isShuttingDown = true;
		await loop.stop();
	};
}
