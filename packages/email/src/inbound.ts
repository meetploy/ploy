import { parseMailbox } from "@/addresses.js";
import { anonymousEmailRow, emailLogsOff } from "@/anonymous-email.js";
import {
	EMAIL_INBOUND_OBJECT_DAYS,
	inboundBucket,
	inboxEmailDomain,
	SES_BOUNCE_WINDOW_MS,
} from "@/config.js";
import { queueSenderFailure } from "@/delivery-failures.js";
import {
	isDmarcReportAddress,
	recordDmarcReportEmail,
} from "@/dmarc-reports.js";
import { isReceivingDomain } from "@/domains.js";
import { consumeInboxQuota, INBOX_DAILY_LIMIT } from "@/quotas.js";
import {
	findReplyRelay,
	isReplyRelayAddress,
	replyRelayRefusal,
} from "@/reply-relay.js";

import {
	db,
	EmailAccessStatus,
	EmailInboundStatus,
	tables,
	EmailDomainStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	EMAIL_INBOUND_MANUAL_RETRIES,
	fullHour,
	matchEmailRoute,
	untaggedEmailAddress,
} from "@meetploy/shared";

import type { EmailNotificationDatabase } from "@/delivery-failures.js";

/** Only authenticated, non-automated envelopes may receive failure reports. */
function canNotifySender(
	mail: Record<string, unknown>,
	receipt: Record<string, unknown>,
	receivedAt: Date | null,
): boolean {
	const age = receivedAt ? Date.now() - receivedAt.getTime() : Infinity;
	if (
		age < -60_000 ||
		age >= SES_BOUNCE_WINDOW_MS ||
		mail.headersTruncated !== false ||
		!Array.isArray(mail.headers)
	) {
		return false;
	}
	const sender = parseMailbox(stringField(mail, "source") ?? "");
	if (
		!sender ||
		/^(?:mailer-daemon|postmaster)$/i.test(sender.localPart.split("+")[0])
	) {
		return false;
	}
	if (
		!["spfVerdict", "dmarcVerdict", "spamVerdict", "virusVerdict"].every(
			(key) => stringField(receipt[key], "status") === "PASS",
		)
	) {
		return false;
	}
	return mail.headers.every((header) => {
		const name = stringField(header, "name")?.toLowerCase();
		const rawValue = stringField(header, "value");
		if (!name || rawValue === null) {
			return false;
		}
		const value = rawValue.replace(/\r\n[ \t]+/g, " ");
		if (/[\r\n]/.test(value)) {
			return false;
		}
		if (name === "auto-submitted") {
			return value.trim().toLowerCase() === "no";
		}
		if (name === "list-id" || name === "x-auto-response-suppress") {
			return false;
		}
		if (name === "precedence" && /\b(?:bulk|list|junk)\b/i.test(value)) {
			return false;
		}
		return (
			name !== "content-type" ||
			!/^(?:multipart\/report|message\/(?:delivery-status|disposition-notification))\b/i.test(
				value.trim(),
			)
		);
	});
}

/** Prefix SES stores received mail under in the inbound bucket. */
export const INBOUND_OBJECT_PREFIX = "inbound/";

/** The parts of an SES receipt notification Ploy reads. */
export interface InboundNotification {
	sesMessageId: string;
	/** SMTP MAIL FROM. */
	source: string;
	recipients: string[];
	from: string | null;
	replyTo: string | null;
	messageId: string | null;
	subject: string;
	bucket: string;
	objectKey: string;
	spam: boolean;
	virus: boolean;
	/** SES's receive time, not the sender-controlled Date header. */
	sesReceivedAt?: Date | null;
	/** Derived only from trusted SES verdicts and a complete non-automated header block. */
	failureNotificationsAllowed?: boolean;
	/** SES verdicts: `PASS`, `FAIL`, `GRAY` or `PROCESSING_FAILED`. */
	spf: string | null;
	dmarc: string | null;
	dkim?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: unknown, key: string): string | null {
	if (!isRecord(record)) {
		return null;
	}
	const value = record[key];
	return typeof value === "string" ? value : null;
}

function firstString(record: unknown, key: string): string | null {
	if (!isRecord(record)) {
		return null;
	}
	const value = record[key];
	return Array.isArray(value) && typeof value[0] === "string" ? value[0] : null;
}

function verdictFailed(receipt: Record<string, unknown>, key: string): boolean {
	return stringField(receipt[key], "status") === "FAIL";
}

/**
 * Reads an SES `Received` notification whose S3 action stored the message.
 * Returns null for anything else.
 */
export function parseInboundNotification(
	value: unknown,
): InboundNotification | null {
	if (!isRecord(value) || value.notificationType !== "Received") {
		return null;
	}
	const { mail, receipt } = value;
	if (!isRecord(mail) || !isRecord(receipt)) {
		return null;
	}
	const action = receipt.action;
	const sesMessageId = stringField(mail, "messageId");
	const bucket = stringField(action, "bucketName");
	const objectKey = stringField(action, "objectKey");
	const recipients = Array.isArray(receipt.recipients)
		? receipt.recipients.filter(
				(recipient): recipient is string => typeof recipient === "string",
			)
		: [];
	if (
		stringField(action, "type") !== "S3" ||
		!sesMessageId ||
		!bucket ||
		!objectKey ||
		recipients.length === 0
	) {
		return null;
	}
	const headers = mail.commonHeaders;
	const timestamp = stringField(mail, "timestamp");
	const sesReceivedAt =
		timestamp && Number.isFinite(Date.parse(timestamp))
			? new Date(timestamp)
			: null;
	return {
		sesReceivedAt,
		failureNotificationsAllowed: canNotifySender(mail, receipt, sesReceivedAt),
		sesMessageId,
		source: stringField(mail, "source") ?? "",
		recipients,
		from: firstString(headers, "from"),
		replyTo: firstString(headers, "replyTo"),
		messageId: stringField(headers, "messageId"),
		subject: stringField(headers, "subject") ?? "",
		bucket,
		objectKey,
		spam: verdictFailed(receipt, "spamVerdict"),
		virus: verdictFailed(receipt, "virusVerdict"),
		spf: stringField(receipt.spfVerdict, "status"),
		dmarc: stringField(receipt.dmarcVerdict, "status"),
		dkim: stringField(receipt.dkimVerdict, "status"),
	};
}

function headerValue(value: string | null, max = 998): string | null {
	return value ? value.replace(/[\r\n]+/g, " ").slice(0, max) : null;
}

/** Stores one recipient of a message; `error` drops it instead of delivering. */
async function insertInbound(
	notification: InboundNotification,
	target: {
		organizationId: string;
		projectId: string | null;
		recipient: string;
		error: string | null;
	},
	database: EmailNotificationDatabase = db,
): Promise<string | null> {
	const logsOff = await emailLogsOff(target.projectId, database);
	const sesReceivedAt = notification.sesReceivedAt ?? null;
	const [row] = await database
		.insert(tables.emailInbound)
		.values({
			...anonymousEmailRow(logsOff),
			organizationId: target.organizationId,
			projectId: target.projectId,
			sesMessageId: notification.sesMessageId,
			sesReceivedAt:
				logsOff && sesReceivedAt ? fullHour(sesReceivedAt) : sesReceivedAt,
			failureNotificationsAllowed:
				notification.failureNotificationsAllowed ?? false,
			recipient: target.recipient,
			envelopeFrom: notification.source.slice(0, 998),
			fromAddress: headerValue(notification.from),
			replyTo: headerValue(notification.replyTo),
			messageId: headerValue(notification.messageId),
			subject: headerValue(notification.subject) ?? "",
			s3Bucket: notification.bucket,
			s3Key: notification.objectKey,
			status: target.error
				? EmailInboundStatus.DROPPED
				: EmailInboundStatus.RECEIVED,
			nextAttemptAt: target.error ? null : new Date(),
			error: target.error,
		})
		.onConflictDoNothing({
			target: [tables.emailInbound.sesMessageId, tables.emailInbound.recipient],
		})
		.returning({ id: tables.emailInbound.id });
	return row?.id ?? null;
}

/**
 * Resolves recipients using current ownership and receiving policy. SES accepts
 * all verified domains; Ploy is the tenant and route authorization boundary.
 */
export async function resolveInboundRecipient(recipient: string): Promise<{
	organizationId: string;
	projectId: string | null;
	error: string | null;
	mailboxMissing: boolean;
	/** Set for a relay address: mail to it is relayed, never delivered. */
	relay: { replier: string } | null;
} | null> {
	const domain = recipient.slice(recipient.lastIndexOf("@") + 1);
	let organizationId: string;
	let projectId: string | null;
	let relay: { replier: string } | null = null;
	if (domain === inboxEmailDomain()) {
		const binding = await db.query.projectEmailBinding.findFirst({
			where: { inboxAddress: { eq: untaggedEmailAddress(recipient) } },
			columns: { projectId: true },
			with: { project: { columns: { organizationId: true } } },
		});
		if (!binding?.project) {
			return null;
		}
		organizationId = binding.project.organizationId;
		projectId = binding.projectId;
	} else {
		const emailDomain = await db.query.emailDomain.findFirst({
			where: { domain: { eq: domain } },
			columns: {
				organizationId: true,
				kind: true,
				status: true,
				receivingEnabled: true,
			},
		});
		if (
			!emailDomain ||
			!isReceivingDomain(emailDomain) ||
			emailDomain.status !== EmailDomainStatus.VERIFIED
		) {
			return null;
		}
		organizationId = emailDomain.organizationId;
		if (isReplyRelayAddress(recipient)) {
			const found = await findReplyRelay(recipient);
			if (found?.organizationId !== organizationId) {
				return null;
			}
			const sender = parseMailbox(found.sender)?.address;
			if (!sender || isReplyRelayAddress(sender)) {
				return null;
			}
			const original = await resolveInboundRecipient(sender);
			if (
				!original ||
				original.error ||
				original.organizationId !== organizationId ||
				original.projectId !== found.projectId
			) {
				return null;
			}
			projectId = found.projectId;
			relay = { replier: found.replier };
		} else {
			const routes = await db.query.emailRoute.findMany({
				where: {
					organizationId: { eq: organizationId },
					pattern: {
						in: [recipient, untaggedEmailAddress(recipient), `*@${domain}`],
					},
				},
				columns: { pattern: true, projectId: true },
				with: { project: { columns: { organizationId: true } } },
			});
			const route = matchEmailRoute(routes, recipient);
			projectId =
				route?.project?.organizationId === organizationId
					? route.projectId
					: null;
		}
	}
	const access = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: organizationId } },
		columns: { status: true },
	});
	return {
		organizationId,
		projectId,
		mailboxMissing:
			!relay &&
			projectId === null &&
			access?.status !== EmailAccessStatus.SUSPENDED,
		relay,
		error:
			access?.status === EmailAccessStatus.SUSPENDED
				? "Email is suspended for this organization."
				: projectId
					? null
					: "No project receives email for this address.",
	};
}

/**
 * Records a received message once per recipient: routed recipients wait for
 * delivery to their project's worker, everything else is dropped with a
 * reason. Recipients on domains no organization receives at are only logged.
 * SNS redelivers notifications, so recording is idempotent.
 */
export async function recordInboundEmail(
	notification: InboundNotification,
): Promise<void> {
	if (
		notification.bucket !== inboundBucket() ||
		!notification.objectKey.startsWith(INBOUND_OBJECT_PREFIX)
	) {
		logger.warn("Inbound email stored outside the inbound bucket", {
			bucket: notification.bucket,
			objectKey: notification.objectKey,
		});
		return;
	}
	const dropReason = notification.virus
		? "The message contains a virus."
		: notification.spam
			? "The message was classified as spam."
			: null;

	for (const raw of notification.recipients) {
		const recipient = parseMailbox(raw)?.address.toLowerCase();
		if (!recipient) {
			continue;
		}
		if (isDmarcReportAddress(recipient)) {
			await recordDmarcReportEmail(notification, recipient);
			continue;
		}
		const target = await resolveInboundRecipient(recipient);
		if (!target) {
			logger.info("Inbound email for an unknown or inactive receiver", {
				sesMessageId: notification.sesMessageId,
			});
			continue;
		}
		const existing = await db.query.emailInbound.findFirst({
			where: { sesMessageId: notification.sesMessageId, recipient },
			columns: { id: true },
		});
		if (existing) {
			if (target.mailboxMissing && !dropReason) {
				await queueSenderFailure(existing.id, "mailbox_missing");
			}
			continue;
		}
		let error = dropReason ?? target.error;
		if (!error && target.relay) {
			error = replyRelayRefusal(notification, target.relay);
		}
		if (!error && recipient.endsWith(`@${inboxEmailDomain()}`)) {
			if (!(await consumeInboxQuota(target.organizationId))) {
				error = `The organization's inboxes received their daily limit of ${INBOX_DAILY_LIMIT} emails.`;
			}
		}
		await db.transaction(async (tx) => {
			const inboundId = await insertInbound(
				notification,
				{ ...target, recipient, error },
				tx,
			);
			if (inboundId && target.mailboxMissing && !dropReason) {
				await queueSenderFailure(inboundId, "mailbox_missing", tx);
			}
		});
	}
}

/** When the stored copy of a message received at `createdAt` expires. */
export function inboundObjectExpiresAt(createdAt: Date): Date {
	return new Date(
		createdAt.getTime() + EMAIL_INBOUND_OBJECT_DAYS * 24 * 60 * 60 * 1000,
	);
}

/**
 * Whether the organization may still redeliver a received email: only a
 * failed one whose stored copy has not expired, a bounded number of times.
 */
export function inboundRetryState(
	row: Pick<
		typeof tables.emailInbound.$inferSelect,
		"status" | "s3Key" | "createdAt" | "manualRetries"
	>,
	now = new Date(),
): { retryable: boolean; manualRetriesRemaining: number } {
	const manualRetriesRemaining = Math.max(
		0,
		EMAIL_INBOUND_MANUAL_RETRIES - row.manualRetries,
	);
	return {
		retryable:
			row.status === EmailInboundStatus.FAILED &&
			row.s3Key !== null &&
			manualRetriesRemaining > 0 &&
			inboundObjectExpiresAt(row.createdAt) > now,
		manualRetriesRemaining,
	};
}
