import {
	and,
	db,
	EmailInboundStatus,
	eq,
	inArray,
	lte,
	OrganizationStatus,
	ProjectStatus,
	RequestLogs,
	sql,
	tables,
	LiveLogLevel,
} from "@meetploy/db";
import { projectLogsOff } from "@meetploy/db/anonymous-rows";
import {
	endedInboundTimes,
	getInboundEmail,
	inboundObjectExpiresAt,
	InboundEmailTooLargeError,
	resolveInboundRecipient,
	queueOwnerFailure,
	queueSenderFailure,
	EmailError,
	isReplyRelayAddress,
	relayReply,
	composeInboundEmail,
} from "@meetploy/email";
import { runProjectWork } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { EMAIL_TRIGGER_HEADER } from "@meetploy/shared";
import { handlerInternalFetch, insertAnonymousLiveLogs } from "@meetploy/tools";

import type { EmailNotificationDatabase } from "@meetploy/email";

type InboundRow = typeof tables.emailInbound.$inferSelect;

/** Messages claimed per run. */
const BATCH_SIZE = 10;
/** How long a claimed message is hidden from other runs while it is delivered. */
const LEASE_MS = 5 * 60 * 1000;
/** Waits before the 2nd, 3rd and 4th attempt; then the message has failed. */
export const EMAIL_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000];
/** One delivery attempt, bounded so a slow handler cannot stall the job. */
const DELIVERY_TIMEOUT_MS = 2 * 60 * 1000;
/** Times one message waits for a sending limit to reset before it fails normally. */
export const EMAIL_LIMIT_MAX_DEFERRALS = 3;
/** The per-recipient limit counts emails per hour. */
const RECIPIENT_LIMIT_WAIT_MS = 60 * 60 * 1000;
/** Spreads deferred deliveries so they do not all retry the moment a limit resets. */
const LIMIT_JITTER_MS = 10 * 60 * 1000;
/** A deferred attempt must run at least this long before the stored copy expires. */
const EXPIRY_MARGIN_MS = 6 * 60 * 60 * 1000;

interface HandlerResult {
	success?: boolean;
	rejected?: string;
	code?: string;
	error?: string;
}

async function claimDueMessages(): Promise<InboundRow[]> {
	const due = db
		.select({ id: tables.emailInbound.id })
		.from(tables.emailInbound)
		.where(
			and(
				eq(tables.emailInbound.status, EmailInboundStatus.RECEIVED),
				lte(tables.emailInbound.nextAttemptAt, new Date()),
			),
		)
		.orderBy(tables.emailInbound.nextAttemptAt)
		.limit(BATCH_SIZE)
		.for("update", { skipLocked: true });

	return await db
		.update(tables.emailInbound)
		.set({
			attempts: sql`${tables.emailInbound.attempts} + 1`,
			nextAttemptAt: new Date(Date.now() + LEASE_MS),
		})
		.where(inArray(tables.emailInbound.id, due))
		.returning();
}

async function finish(
	row: InboundRow,
	values: Partial<typeof tables.emailInbound.$inferInsert>,
	database?: EmailNotificationDatabase,
): Promise<boolean> {
	if (!database) {
		return await db.transaction((tx) => finish(row, values, tx));
	}
	const updated = await database
		.update(tables.emailInbound)
		.set({ ...values, ...endedInboundTimes(values.deliveredAt) })
		.where(
			and(
				eq(tables.emailInbound.id, row.id),
				values.status === EmailInboundStatus.REJECTED
					? inArray(tables.emailInbound.status, [
							EmailInboundStatus.RECEIVED,
							EmailInboundStatus.FAILED,
						])
					: eq(tables.emailInbound.status, EmailInboundStatus.RECEIVED),
			),
		)
		.returning({ id: tables.emailInbound.id });
	if (
		updated.length > 0 &&
		values.status === EmailInboundStatus.FAILED &&
		values.error &&
		isFirstFailure(row)
	) {
		await recordInboundFailure(row, values.error, database);
	}
	return updated.length > 0;
}

async function finishFailure(
	row: InboundRow,
	values: { error: string; size?: number },
): Promise<void> {
	await db.transaction(async (tx) => {
		const changed = await finish(
			row,
			{ ...values, status: EmailInboundStatus.FAILED },
			tx,
		);
		if (changed && isFirstFailure(row)) {
			await queueOwnerFailure(row.id, tx);
		}
		await queueSenderFailure(row.id, "delivery_failed", tx);
	});
}

/** Schedules another attempt, or fails the message once retries run out. */
async function retryOrFail(row: InboundRow, error: string): Promise<void> {
	const delay = EMAIL_RETRY_DELAYS_MS[row.attempts - 1];
	if (delay === undefined) {
		await finishFailure(row, { error: error.slice(0, 1000) });
		return;
	}
	await db.transaction(async (tx) => {
		const updated = await tx
			.update(tables.emailInbound)
			.set({
				nextAttemptAt: new Date(Date.now() + delay),
				error: error.slice(0, 1000),
			})
			.where(
				and(
					eq(tables.emailInbound.id, row.id),
					eq(tables.emailInbound.status, EmailInboundStatus.RECEIVED),
				),
			)
			.returning({ id: tables.emailInbound.id });
		if (updated.length > 0 && isFirstFailure(row)) {
			await recordInboundFailure(row, error, tx);
			await queueOwnerFailure(row.id, tx);
		}
	});
}

/**
 * A rolled-back first failure leaves error null, even if a new claim raised
 * attempts. A wait for a sending limit sets error without counting an attempt,
 * so after one the first counted attempt is the first failure.
 */
function isFirstFailure(row: InboundRow): boolean {
	return row.error === null || (row.limitDeferrals > 0 && row.attempts === 1);
}

/** When a delivery a sending limit refused may run again, or null for other errors. */
export function limitResumesAt(
	code: string | undefined,
	now = new Date(),
): Date | null {
	const jitter = 60_000 + Math.floor(Math.random() * LIMIT_JITTER_MS);
	if (code === "quota_exceeded") {
		return new Date(
			Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) +
				jitter,
		);
	}
	if (code === "recipient_rate_limited") {
		return new Date(now.getTime() + RECIPIENT_LIMIT_WAIT_MS + jitter);
	}
	return null;
}

/**
 * Postpones a delivery refused by a daily or per-recipient sending limit until
 * the limit resets. The wait does not use up an attempt and sends no failure
 * notices. Returns false once the message has waited its share, or when its
 * stored copy would expire first; it then fails like any other error.
 */
async function deferForLimit(
	row: InboundRow,
	code: string | undefined,
	error: string,
): Promise<boolean> {
	const resumeAt = limitResumesAt(code);
	if (
		!resumeAt ||
		row.limitDeferrals >= EMAIL_LIMIT_MAX_DEFERRALS ||
		resumeAt.getTime() >
			inboundObjectExpiresAt(row.createdAt).getTime() - EXPIRY_MARGIN_MS
	) {
		return false;
	}
	await db.transaction(async (tx) => {
		const updated = await tx
			.update(tables.emailInbound)
			.set({
				attempts: sql`greatest(${tables.emailInbound.attempts} - 1, 0)`,
				limitDeferrals: sql`${tables.emailInbound.limitDeferrals} + 1`,
				nextAttemptAt: resumeAt,
				error: error.slice(0, 1000),
			})
			.where(
				and(
					eq(tables.emailInbound.id, row.id),
					eq(tables.emailInbound.status, EmailInboundStatus.RECEIVED),
				),
			)
			.returning({ id: tables.emailInbound.id });
		if (updated.length > 0) {
			await recordInboundFailure(
				row,
				error,
				tx,
				` Delivery is retried after ${resumeAt.toISOString()}.`,
			);
		}
	});
	return true;
}

/**
 * Sends a reply received at a relay address on to the original sender. A
 * provider failure is retried; a refusal (quota, suppression, access) is not.
 */
async function relayInboundEmail(
	row: InboundRow,
	raw: Uint8Array,
): Promise<void> {
	let result;
	try {
		result = await relayReply(row, raw);
	} catch (error) {
		if (
			error instanceof EmailError &&
			(await deferForLimit(row, error.code, error.message))
		) {
			return;
		}
		if (error instanceof EmailError && error.code !== "send_failed") {
			await finish(row, {
				status: EmailInboundStatus.FAILED,
				size: raw.byteLength,
				error: error.message.slice(0, 1000),
			});
			return;
		}
		await retryOrFail(
			row,
			`The reply could not be relayed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	if ("dropped" in result) {
		await finish(row, {
			status: EmailInboundStatus.DROPPED,
			size: raw.byteLength,
			error: result.dropped,
		});
		return;
	}
	await finish(row, {
		status: EmailInboundStatus.RELAYED,
		size: raw.byteLength,
		error: null,
		deliveredAt: new Date(),
	});
}

async function parseResult(response: Response): Promise<HandlerResult> {
	try {
		return (await response.json()) as HandlerResult;
	} catch {
		return {};
	}
}

/**
 * Delivers one received message to the `email()` handler of its project's
 * production deployment, like a cron trigger: the raw message is the body,
 * the envelope travels in trusted `X-Ploy-Email-*` headers.
 */
export async function deliverInboundEmail(row: InboundRow): Promise<void> {
	const project = row.projectId
		? await db.query.project.findFirst({
				where: { id: { eq: row.projectId } },
				columns: { status: true, deploymentUrl: true, organizationId: true },
				with: { organization: { columns: { status: true } } },
			})
		: undefined;
	if (
		!project ||
		project.organizationId !== row.organizationId ||
		project.status !== ProjectStatus.ACTIVE ||
		project.organization?.status !== OrganizationStatus.ACTIVE
	) {
		await finish(row, {
			status: EmailInboundStatus.DROPPED,
			error: "The project or organization is not active.",
		});
		return;
	}
	const receiver = await resolveInboundRecipient(row.recipient);
	if (
		!receiver ||
		receiver.error ||
		receiver.organizationId !== row.organizationId ||
		receiver.projectId !== row.projectId
	) {
		await finish(row, {
			status: EmailInboundStatus.DROPPED,
			error:
				receiver?.error ??
				"The receiving address no longer routes to this project.",
		});
		return;
	}
	if (!row.s3Bucket || !row.s3Key) {
		await finishFailure(row, { error: "The stored message has expired." });
		return;
	}

	let raw: Uint8Array;
	try {
		raw = await getInboundEmail(row.s3Bucket, row.s3Key);
	} catch (error) {
		if (error instanceof InboundEmailTooLargeError) {
			await finish(row, {
				status: EmailInboundStatus.DROPPED,
				error: error.message,
			});
			return;
		}
		logger.warn("Could not read an inbound email", {
			inboundId: row.id,
			err: error instanceof Error ? error : new Error(String(error)),
		});
		await retryOrFail(row, "The message could not be read. Retrying.");
		return;
	}

	if (isReplyRelayAddress(row.recipient)) {
		await relayInboundEmail(row, raw);
		return;
	}

	const composed = await composeInboundEmail(row, raw);
	if (composed) {
		await finish(row, {
			status:
				"sent" in composed
					? EmailInboundStatus.RELAYED
					: EmailInboundStatus.DROPPED,
			failureNotificationsAllowed: false,
			size: raw.byteLength,
			error: "dropped" in composed ? composed.dropped : null,
			deliveredAt: "sent" in composed ? new Date() : null,
		});
		return;
	}

	let response: Response;
	try {
		response = await handlerInternalFetch(
			project.deploymentUrl,
			"/_ploy/email/trigger",
			{
				method: "POST",
				headers: {
					[EMAIL_TRIGGER_HEADER]: "true",
					"X-Ploy-Email-Id": row.id,
					"X-Ploy-Email-From": row.envelopeFrom,
					"X-Ploy-Email-To": row.recipient,
					"X-Ploy-Host": project.deploymentUrl,
					"X-Trace-Id": row.id,
					"Content-Type": "message/rfc822",
				},
				body: new Uint8Array(raw),
				signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
			},
		);
	} catch (error) {
		await retryOrFail(
			row,
			`The deployment could not be reached: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}

	const result = await parseResult(response);
	if (response.ok && result.success) {
		await finish(row, {
			status: result.rejected
				? EmailInboundStatus.REJECTED
				: EmailInboundStatus.DELIVERED,
			...(result.rejected ? { failureNotificationsAllowed: false } : {}),
			rejectReason: result.rejected?.slice(0, 1000) ?? null,
			error: null,
			size: raw.byteLength,
			deliveredAt: new Date(),
		});
		return;
	}
	if (result.code === "no_email_handler") {
		await finishFailure(row, {
			size: raw.byteLength,
			error: result.error ?? "The deployment has no email() handler.",
		});
		return;
	}
	const error =
		result.error ?? `The email() handler failed (HTTP ${response.status}).`;
	if (await deferForLimit(row, result.code, error)) {
		return;
	}
	await retryOrFail(row, error);
}

/**
 * Delivers received email that is due: new messages right away, failed
 * attempts after a backoff of 30 seconds, 2 minutes and 10 minutes, and
 * attempts a sending limit refused once that limit resets.
 */
export async function processEmailInboundJob(): Promise<void> {
	const rows = await claimDueMessages();
	const projects = await db.query.project.findMany({
		where: { id: { in: rows.flatMap((row) => row.projectId ?? []) } },
		columns: { id: true, requestLogs: true },
	});
	const projectsById = new Map(projects.map((item) => [item.id, item]));
	await Promise.all(
		rows.map((row) =>
			runProjectWork(
				row.projectId !== null &&
					projectLogsOff(projectsById.get(row.projectId)),
				async () => {
					try {
						await deliverInboundEmail(row);
					} catch (error) {
						logger.error("Inbound email delivery failed", {
							inboundId: row.id,
							err: error instanceof Error ? error : new Error(String(error)),
						});
					}
				},
			),
		),
	);
}

async function recordInboundFailure(
	row: InboundRow,
	error: string,
	tx: EmailNotificationDatabase,
	/** Names a time, so it is left out while request logs are off. */
	retryNote = "",
): Promise<void> {
	if (!row.projectId) {
		return;
	}
	const project = await tx.query.project.findFirst({
		where: { id: row.projectId, organizationId: row.organizationId },
		columns: { latestDeploymentId: true, requestLogs: true },
	});
	if (!project?.latestDeploymentId) {
		return;
	}
	const keepsRequestLogs = project.requestLogs !== RequestLogs.OFF;
	const log = {
		deploymentId: project.latestDeploymentId,
		level: LiveLogLevel.ERROR,
		message: {
			message: `EmailDeliveryError: ${`${error}${keepsRequestLogs ? retryNote : ""}`.slice(0, 1000)}`,
		},
		metadata: {
			source: "email",
			projectId: row.projectId,
			organizationId: row.organizationId,
			attempt: row.attempts,
		},
	};
	if (!keepsRequestLogs) {
		await insertAnonymousLiveLogs(tx, [{ ...log, timestamp: new Date() }]);
		return;
	}
	await tx.insert(tables.liveLog).values({
		...log,
		metadata: { ...log.metadata, inboundId: row.id },
		requestUrl: "/_ploy/email/trigger",
		traceId: row.id,
		processedAt: new Date(),
	});
}
