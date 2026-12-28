import { sql, type SQL } from "drizzle-orm";

import {
	db,
	isDatabaseUnavailableError,
	MessageStatus,
	tables,
} from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	memoryLimitAnswer,
	PAUSED_WORKER_RETRY_MS,
	QUEUE_MAX_RETRY_DELAY_MS,
	readQueueDelivery,
	type QueueDeliveryFailure,
} from "@meetploy/shared";
import { handlerInternalFetch, startPollingLoop } from "@meetploy/tools";

import { activeScopeSql, INACTIVE_SCOPE_ERROR } from "./active-scope.js";
import { jobConcurrencySql, usageHeldSql } from "./admission.js";
import { withRenewedClaim } from "./claim-renewal.js";
import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";
import { InFlightWork, type StopPolling } from "./in-flight.js";
import { recordQueueOutcome } from "./operation-outcomes.js";
import { measureBrokerPoll } from "./poll-metrics.js";

const QUEUE_RETRY_BASE_DELAY_MS = 1000;
const QUEUE_RETRY_MAX_DELAY_MS = 60_000;

export const ABANDONED_DELIVERY_ERROR =
	"Delivery abandoned: no handler result was recorded before the delivery lease expired";

const QUEUE_POLL_INTERVAL = Number(process.env.QUEUE_POLL_INTERVAL) || 1000;
const QUEUE_POLL_BATCH_SIZE = Math.max(
	1,
	Number(process.env.QUEUE_POLL_BATCH_SIZE) || 100,
);

let isShuttingDown = false;
let dropsUnsentClaims = false;
const deliveries = new InFlightWork();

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

// A message being delivered keeps its project's slot while its visibility
// timeout runs, and for at least this long after it was claimed, since a
// handler invocation can outlast a short visibility timeout. A message whose
// broker died mid-delivery stops holding a slot after this.
const QUEUE_IN_FLIGHT_GRACE_SECONDS = 15 * 60;

/**
 * How long a delivery may take before it counts as failed. A handler that hangs
 * holds one of its project's slots until then, on every attempt.
 */
const QUEUE_DELIVERY_LIMIT_MS = 30 * 60 * 1000;

const QUEUE_CLAIM_RENEWAL_MS = 60 * 1000;
/** Long enough that the claim holds when one renewal fails. */
const QUEUE_RENEWED_CLAIM_SECONDS = 150;

/**
 * Extends the claim of a delivery that is still running. Only `visible_at`
 * moves: it alone keeps a message from counting as abandoned, also for a broker
 * that does not renew, and `updated_at` stays the time of the claim.
 */
async function renewQueueClaim(message: ClaimedQueueMessage): Promise<void> {
	await db.execute(sql`
		UPDATE ${tables.queueMessage}
		SET visible_at = GREATEST(
			visible_at,
			NOW() + MAKE_INTERVAL(secs => ${QUEUE_RENEWED_CLAIM_SECONDS})
		)
		WHERE id = ${message.id}
			AND status = ${MessageStatus.PROCESSING}
			AND attempt = ${message.attempt}
	`);
}

/**
 * Claims the next batch of visible messages. Messages of a deleted project or
 * organization are dead-lettered in the same statement instead of being
 * claimed, so they are never delivered.
 *
 * Every message of a project runs on the handler pod that owns its host, so
 * each project may have only its plan's number of messages in flight, and the
 * batch takes the oldest messages of each project up to its free slots rather
 * than the oldest messages overall. Messages over the cap stay pending.
 *
 * The claim walks the distinct (queue, project) pairs that have pending
 * messages with a skip scan over queue_message_claim_idx and reads at most the
 * organization's cap of each pair's oldest visible messages, so a large
 * backlog costs one short index range per pair instead of a scan of every
 * pending message. Messages without a source project are read per queue.
 */
export async function claimPendingQueueMessages(): Promise<
	ClaimedQueueMessage[]
> {
	// The oldest visible pending messages matching `scope`, at most the
	// queue's cap. Built per call: Drizzle mutates embedded fragments.
	const messagesSql = (scope: SQL) => sql`
		SELECT
			qm.id,
			qm.visible_at,
			coalesce(qm.source_project_id, qm.queue_id) AS scope_key,
			${activeScopeSql(sql`candidate_queue.organization_id`, sql`qm.source_project_id`)} AS active
		FROM ${tables.queueMessage} qm
		WHERE qm.status = ${MessageStatus.PENDING}
			AND ${scope}
			AND qm.visible_at <= NOW()
		ORDER BY qm.visible_at
		LIMIT candidate_queue.cap
	`;

	return await db.transaction(async (tx) => {
		const result = await tx.execute(sql`
			WITH RECURSIVE pending_pair AS (
				(
					SELECT p.queue_id, p.source_project_id
					FROM ${tables.queueMessage} p
					WHERE p.status = ${MessageStatus.PENDING}
						AND p.source_project_id IS NOT NULL
					ORDER BY p.queue_id, p.source_project_id
					LIMIT 1
				)
				UNION ALL
				SELECT next_pair.queue_id, next_pair.source_project_id
				FROM pending_pair
				CROSS JOIN LATERAL (
					SELECT p.queue_id, p.source_project_id
					FROM ${tables.queueMessage} p
					WHERE p.status = ${MessageStatus.PENDING}
						AND p.source_project_id IS NOT NULL
						AND (p.queue_id, p.source_project_id)
							> (pending_pair.queue_id, pending_pair.source_project_id)
					ORDER BY p.queue_id, p.source_project_id
					LIMIT 1
				) next_pair
			), in_flight AS MATERIALIZED (
				SELECT coalesce(p.source_project_id, p.queue_id) AS scope_key, count(*)::int AS n
				FROM ${tables.queueMessage} p
				WHERE p.status = ${MessageStatus.PROCESSING}
					AND (
						p.visible_at > NOW()
						OR p.updated_at > NOW() - MAKE_INTERVAL(secs => ${QUEUE_IN_FLIGHT_GRACE_SECONDS})
					)
				GROUP BY 1
			), candidate_queue AS MATERIALIZED (
				SELECT
					q.id,
					q.organization_id,
					candidate_org.usage_limited_at,
					${jobConcurrencySql("queue", sql`candidate_org.plan`)} AS cap
				FROM ${tables.queue} q
				LEFT JOIN ${tables.organization} candidate_org
					ON candidate_org.id = q.organization_id
			), candidates AS MATERIALIZED (
				SELECT
					qm.id,
					qm.visible_at,
					qm.scope_key,
					qm.active,
					candidate_queue.cap - coalesce(in_flight.n, 0) AS slots
				FROM (
					SELECT pending_pair.queue_id, project_message.*
					FROM pending_pair
					JOIN candidate_queue ON candidate_queue.id = pending_pair.queue_id
					CROSS JOIN LATERAL (
						${messagesSql(sql`qm.source_project_id = pending_pair.source_project_id AND qm.queue_id = pending_pair.queue_id`)}
					) project_message
					UNION ALL
					SELECT candidate_queue.id, sourceless_message.*
					FROM candidate_queue
					CROSS JOIN LATERAL (
						${messagesSql(sql`qm.source_project_id IS NULL AND qm.queue_id = candidate_queue.id`)}
					) sourceless_message
				) qm
				JOIN candidate_queue ON candidate_queue.id = qm.queue_id
				LEFT JOIN in_flight ON in_flight.scope_key = qm.scope_key
				WHERE NOT qm.active
					OR (
						coalesce(in_flight.n, 0) < candidate_queue.cap
						AND NOT ${usageHeldSql(sql`candidate_queue.usage_limited_at`)}
					)
			), admitted AS (
				SELECT id, active FROM (
					SELECT
						candidates.*,
						row_number() OVER (
							PARTITION BY scope_key, active ORDER BY visible_at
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

export async function processQueueMessage(
	message: ClaimedQueueMessage,
): Promise<void> {
	const { deploymentHost } = message;
	const createdAt =
		message.createdAt instanceof Date
			? message.createdAt
			: new Date(message.createdAt);

	if (!deploymentHost) {
		logger.warn("Queue message missing deploymentHost, skipping", {
			messageId: message.id,
		});
		// Mark as dead-lettered since we can't process it
		await recordQueueOutcome(
			message.id,
			"failure",
			{
				status: MessageStatus.DEAD_LETTER,
				deadLetteredAt: new Date(),
				lastError: "Missing deployment host",
			},
			message.attempt,
		);
		return;
	}

	let delivery: { failure: QueueDeliveryFailure | null; pausedError?: string };
	try {
		delivery = await withRenewedClaim(
			QUEUE_CLAIM_RENEWAL_MS,
			() => renewQueueClaim(message),
			async () => {
				const response = await handlerInternalFetch(
					deploymentHost,
					"/_ploy/queue/message",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Ploy-Queue-Message": message.id,
							"X-Ploy-Queue-Name": message.queueName,
							"X-Ploy-Host": deploymentHost,
							...buildTrustedDeploymentHeaders(message),
						},
						body: JSON.stringify({
							payload: message.payload,
							attempt: message.attempt,
							timestamp: createdAt.toISOString(),
						}),
						signal: AbortSignal.timeout(QUEUE_DELIVERY_LIMIT_MS),
					},
				);

				if (memoryLimitAnswer(response) === "paused") {
					return { failure: null, pausedError: await response.text() };
				}
				return { failure: await readQueueDelivery(response) };
			},
		);
	} catch (error) {
		delivery = {
			failure: {
				error: error instanceof Error ? error.message : String(error),
			},
		};
	}
	const { failure, pausedError } = delivery;

	if (pausedError !== undefined) {
		// The worker was not started, so this was no attempt.
		await recordQueueOutcome(
			message.id,
			"failure",
			{
				status: MessageStatus.PENDING,
				attempt: message.attempt - 1,
				visibleAt: new Date(Date.now() + PAUSED_WORKER_RETRY_MS),
				lastError: pausedError,
			},
			message.attempt,
		);
		return;
	}

	if (failure === null) {
		await recordQueueOutcome(
			message.id,
			"success",
			{
				status: MessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			},
			message.attempt,
		);

		logger.info("Queue message processed", {
			messageId: message.id,
			queueName: message.queueName,
		});
		return;
	}

	logger.error("Queue message processing error", {
		messageId: message.id,
		error: failure.error,
		retryDelayMs: failure.retryDelayMs,
		deadLetter: failure.deadLetter,
	});

	await recordQueueOutcome(
		message.id,
		"failure",
		failedDeliveryValues(message.attempt, message.maxAttempts, failure),
		message.attempt,
	);
}

/**
 * Recovers abandoned deliveries, then claims and delivers the next batch. A
 * failed recovery must not stop deliveries, so its error is raised only after
 * the claim, unless the database itself is unreachable.
 */
export async function pollQueueMessages(): Promise<void> {
	// Stop polling during shutdown
	if (isShuttingDown) {
		return;
	}

	let recoveryError: unknown = null;
	try {
		await recoverAbandonedQueueMessages();
	} catch (error) {
		if (isDatabaseUnavailableError(error)) {
			throw error;
		}
		recoveryError = error;
	}

	const pendingMessages = isShuttingDown
		? []
		: await claimPendingQueueMessages();

	for (const message of pendingMessages) {
		// A shutdown that waits for deliveries also sends what was claimed as it
		// began: no other broker can claim it before it counts as abandoned.
		if (dropsUnsentClaims) {
			break;
		}

		// Not awaited, to allow parallel processing.
		deliveries.track(
			processQueueMessage(message).catch((error) => {
				logger.error("Unexpected error processing queue message", {
					messageId: message.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}),
		);
	}

	if (recoveryError !== null) {
		throw new Error(
			`Recovering abandoned queue messages failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
			{ cause: recoveryError },
		);
	}
}

export function startQueuePolling(): StopPolling {
	const loop = startPollingLoop({
		name: "queue-messages",
		intervalMs: QUEUE_POLL_INTERVAL,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "poll-queue-messages" },
				() => measureBrokerPoll("queue_poll", pollQueueMessages),
			),
		context: { batchSize: QUEUE_POLL_BATCH_SIZE },
	});

	// Return cleanup function for graceful shutdown
	return async ({ waitForWork = false } = {}) => {
		isShuttingDown = true;
		dropsUnsentClaims = !waitForWork;
		await loop.stop();
		if (waitForWork) {
			await deliveries.settled();
		}
	};
}
/**
 * The outcome of a failed delivery: another attempt after the delay its
 * handler asked for (clamped to QUEUE_MAX_RETRY_DELAY_MS) or else an
 * exponential backoff, or the dead-letter state once the queue's attempts are
 * used up or the handler asked for it.
 */
export function failedDeliveryValues(
	attempt: number,
	maxAttempts: number,
	failure: string | QueueDeliveryFailure,
	now = Date.now(),
): Partial<typeof tables.queueMessage.$inferInsert> {
	const { error, retryDelayMs, deadLetter }: QueueDeliveryFailure =
		typeof failure === "string" ? { error: failure } : failure;
	if (deadLetter || attempt >= maxAttempts) {
		return {
			status: MessageStatus.DEAD_LETTER,
			deadLetteredAt: new Date(now),
			lastError: error,
		};
	}
	const delayMs =
		retryDelayMs === undefined
			? Math.min(
					QUEUE_RETRY_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)),
					QUEUE_RETRY_MAX_DELAY_MS,
				)
			: Math.min(Math.max(retryDelayMs, 0), QUEUE_MAX_RETRY_DELAY_MS);
	return {
		status: MessageStatus.PENDING,
		visibleAt: new Date(now + delayMs),
		lastError: error,
	};
}

/**
 * Returns deliveries whose broker stopped before recording the handler's
 * result (a restart, rollout or crash) to the queue. A message counts as
 * abandoned once it is past its visibility timeout and was claimed at least
 * QUEUE_IN_FLIGHT_GRACE_SECONDS ago, the same point at which it stops holding
 * its project's slot. It is retried like a failed delivery, or dead-lettered if
 * that was its last attempt. A late result of the abandoned attempt is
 * discarded, since outcomes are only recorded for the attempt still processing.
 */
export async function recoverAbandonedQueueMessages(
	now = Date.now(),
): Promise<number> {
	const abandoned = await db.query.queueMessage.findMany({
		where: {
			status: MessageStatus.PROCESSING,
			visibleAt: { lte: new Date(now) },
			updatedAt: {
				lte: new Date(now - QUEUE_IN_FLIGHT_GRACE_SECONDS * 1000),
			},
		},
		columns: { id: true, attempt: true },
		with: { queue: { columns: { maxAttempts: true } } },
		orderBy: (qm, { asc }) => asc(qm.visibleAt),
		limit: QUEUE_POLL_BATCH_SIZE,
	});

	for (const message of abandoned) {
		logger.warn("Recovering abandoned queue message delivery", {
			messageId: message.id,
			attempt: message.attempt,
		});
		await recordQueueOutcome(
			message.id,
			"failure",
			// A message whose queue was deleted cannot be delivered again.
			failedDeliveryValues(
				message.attempt,
				message.queue?.maxAttempts ?? 0,
				ABANDONED_DELIVERY_ERROR,
				now,
			),
			message.attempt,
		);
	}

	return abandoned.length;
}
