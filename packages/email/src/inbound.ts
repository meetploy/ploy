import { parseMailbox } from "@/addresses.js";
import { inboundBucket, inboxEmailDomain } from "@/config.js";
import { isReceivingDomain } from "@/domains.js";
import { consumeInboxQuota, INBOX_DAILY_LIMIT } from "@/quotas.js";

import {
	db,
	EmailAccessStatus,
	EmailInboundStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { matchEmailRoute, untaggedEmailAddress } from "@meetploy/shared";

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
	return {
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
): Promise<void> {
	await db
		.insert(tables.emailInbound)
		.values({
			organizationId: target.organizationId,
			projectId: target.projectId,
			sesMessageId: notification.sesMessageId,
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
		});
}

/**
 * Mail to a project's inbox address. Inboxes need no email access, so they
 * are capped per organization and stop when an admin suspends email.
 */
async function recordInboxEmail(
	notification: InboundNotification,
	recipient: string,
	dropReason: string | null,
): Promise<void> {
	const binding = await db.query.projectEmailBinding.findFirst({
		where: { inboxAddress: { eq: untaggedEmailAddress(recipient) } },
		columns: { projectId: true },
		with: { project: { columns: { organizationId: true } } },
	});
	const organizationId = binding?.project?.organizationId;
	if (!binding || !organizationId) {
		logger.info("Inbound email for an unknown inbox", {
			sesMessageId: notification.sesMessageId,
		});
		return;
	}

	const access = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: organizationId } },
		columns: { status: true },
	});
	const error =
		dropReason ??
		(access?.status === EmailAccessStatus.SUSPENDED
			? "Email is suspended for this organization."
			: (await consumeInboxQuota(organizationId))
				? null
				: `The organization's inboxes received their daily limit of ${INBOX_DAILY_LIMIT} emails.`);
	await insertInbound(notification, {
		organizationId,
		projectId: binding.projectId,
		recipient,
		error,
	});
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
		const domain = recipient.slice(recipient.lastIndexOf("@") + 1);
		if (domain === inboxEmailDomain()) {
			await recordInboxEmail(notification, recipient, dropReason);
			continue;
		}
		const emailDomain = await db.query.emailDomain.findFirst({
			where: { domain: { eq: domain } },
			columns: { organizationId: true, kind: true, receivingEnabled: true },
		});
		if (!emailDomain || !isReceivingDomain(emailDomain)) {
			logger.info("Inbound email for a domain that does not receive", {
				domain,
				sesMessageId: notification.sesMessageId,
			});
			continue;
		}

		const routes = await db.query.emailRoute.findMany({
			where: {
				organizationId: { eq: emailDomain.organizationId },
				pattern: {
					in: [recipient, untaggedEmailAddress(recipient), `*@${domain}`],
				},
			},
			columns: { pattern: true, projectId: true },
		});
		const route = matchEmailRoute(routes, recipient);
		if (!route) {
			logger.info("Inbound email without a route", {
				organizationId: emailDomain.organizationId,
				sesMessageId: notification.sesMessageId,
			});
		}
		await insertInbound(notification, {
			organizationId: emailDomain.organizationId,
			projectId: route?.projectId ?? null,
			recipient,
			error:
				dropReason ??
				(route ? null : "No project receives email for this address."),
		});
	}
}
