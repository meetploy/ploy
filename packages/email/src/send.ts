import { formatMailbox, parseMailbox } from "@/addresses.js";
import { tenantName } from "@/domains.js";
import { EmailError } from "@/errors.js";
import { emailProvider } from "@/providers/index.js";
import { consumeDailyQuota, consumeRecipientQuota } from "@/quotas.js";

import {
	db,
	EmailAccessStatus,
	EmailDomainStatus,
	EmailMessageStatus,
	tables,
	shortid,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { MAX_WORKER_EMAIL_RECIPIENTS } from "@meetploy/shared";

import type { ProviderSendResult } from "@/providers/types.js";
import type { EmailPurpose } from "@meetploy/db";
import type { Mailbox } from "@meetploy/shared";

export interface SendEmailInput {
	organizationId: string;
	projectId: string | null;
	purpose: EmailPurpose;
	/** `local@domain` or `Name <local@domain>` on a verified domain of the org. */
	from: string;
	/** One or more recipients; to, cc and bcc together hold at most 50. */
	to: string | string[];
	cc?: string[];
	bcc?: string[];
	replyTo?: string;
	subject: string;
	/** Either body may be empty, never both. */
	html: string;
	text: string;
	/** Extra headers, already checked with `parseEmailHeaders`. */
	headers?: Record<string, string>;
}

export interface SentEmail {
	/** Ploy message ID of the first recipient. */
	id: string;
	/** One Ploy message ID per recipient, in to, cc, bcc order. */
	ids: string[];
	providerMessageId: string;
	/** The Message-ID header, `<…>`, that replies refer to. */
	messageId: string;
}

/** Whether the organization may send email at all. */
export async function organizationEmailAccess(organizationId: string) {
	return await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: organizationId } },
	});
}

async function assertNotSuppressed(
	organizationId: string,
	emails: string[],
): Promise<void> {
	const suppressed = await db.query.emailSuppression.findFirst({
		where: {
			email: { in: emails },
			OR: [
				{ organizationId: { isNull: true } },
				{ organizationId: { eq: organizationId } },
			],
		},
		columns: { email: true, reason: true },
	});
	if (suppressed) {
		throw new EmailError(
			"recipient_suppressed",
			`${emails.length > 1 ? `${suppressed.email}: this` : "This"} address ${suppressed.reason === "complaint" ? "marked earlier mail as spam" : "bounced"} and is no longer emailed.`,
		);
	}
}

/**
 * Parses every recipient and drops repeats, so an address listed in both
 * `to` and `cc` is sent (and counted) once.
 */
function parseRecipients(input: Pick<SendEmailInput, "to" | "cc" | "bcc">): {
	to: string[];
	cc: string[];
	bcc: string[];
} {
	const seen = new Set<string>();
	const parse = (list: string[]) =>
		list.flatMap((value) => {
			const mailbox = parseMailbox(value);
			if (!mailbox) {
				throw new EmailError(
					"invalid_recipient",
					`The recipient ${value} is invalid.`,
				);
			}
			const address = mailbox.address.toLowerCase();
			if (seen.has(address)) {
				return [];
			}
			seen.add(address);
			return [address];
		});

	const recipients = {
		to: parse(Array.isArray(input.to) ? input.to : [input.to]),
		cc: parse(input.cc ?? []),
		bcc: parse(input.bcc ?? []),
	};
	if (recipients.to.length === 0) {
		throw new EmailError(
			"invalid_recipient",
			"At least one recipient is required.",
		);
	}
	if (seen.size > MAX_WORKER_EMAIL_RECIPIENTS) {
		throw new EmailError(
			"too_many_recipients",
			`An email may have at most ${MAX_WORKER_EMAIL_RECIPIENTS} recipients.`,
		);
	}
	return recipients;
}

type SendTarget = Pick<
	SendEmailInput,
	"organizationId" | "projectId" | "purpose" | "from" | "to" | "cc" | "bcc"
>;

interface AuthorizedSend {
	sender: Mailbox;
	emailDomainId: string;
	to: string[];
	cc: string[];
	bcc: string[];
	recipients: string[];
}

/**
 * Checks, in order: the organization is approved, the sender's domain is
 * verified for it, no recipient is suppressed, and the daily and
 * per-recipient quotas. Every check covers every recipient, so a refused
 * email reaches nobody.
 */
async function authorizeSend(input: SendTarget): Promise<AuthorizedSend> {
	const access = await organizationEmailAccess(input.organizationId);
	if (access?.status !== EmailAccessStatus.APPROVED) {
		throw new EmailError(
			"access_not_approved",
			"Email sending is not enabled for this organization.",
		);
	}

	const sender = parseMailbox(input.from);
	if (!sender) {
		throw new EmailError("invalid_sender", "The sender address is invalid.");
	}
	const domain = await db.query.emailDomain.findFirst({
		where: {
			organizationId: { eq: input.organizationId },
			domain: { eq: sender.domain },
			status: EmailDomainStatus.VERIFIED,
		},
		columns: { id: true },
	});
	if (!domain) {
		throw new EmailError(
			"domain_not_verified",
			`${sender.domain} is not a verified sending domain of this organization.`,
		);
	}

	const { to, cc, bcc } = parseRecipients(input);
	const recipients = [...to, ...cc, ...bcc];
	await assertNotSuppressed(input.organizationId, recipients);

	const scope = input.projectId ?? input.organizationId;
	if (
		!(await consumeDailyQuota(
			scope,
			input.purpose,
			access.projectDailyLimit,
			recipients.length,
		))
	) {
		throw new EmailError(
			"quota_exceeded",
			"The daily email limit for this project has been reached.",
		);
	}
	for (const recipient of recipients) {
		if (!(await consumeRecipientQuota(input.organizationId, recipient))) {
			throw new EmailError(
				"recipient_rate_limited",
				`Too many emails to ${recipients.length > 1 ? recipient : "this address"}. Try again later.`,
			);
		}
	}

	return { sender, emailDomainId: domain.id, to, cc, bcc, recipients };
}

/**
 * Hands an authorized email to the provider and stores one `email_message`
 * row per recipient, failed or sent.
 */
async function deliver(
	input: SendTarget,
	authorized: AuthorizedSend,
	subject: string,
	send: (common: {
		purpose: EmailPurpose;
		tenant: string;
		tags: Record<string, string>;
	}) => Promise<ProviderSendResult>,
): Promise<SentEmail> {
	const rows = authorized.recipients.map((toAddress) => ({
		id: shortid(),
		organizationId: input.organizationId,
		projectId: input.projectId,
		emailDomainId: authorized.emailDomainId,
		purpose: input.purpose,
		fromAddress: authorized.sender.address,
		toAddress,
		subject: subject.slice(0, 998),
	}));

	let providerMessageId: string;
	let messageId: string;
	try {
		({ messageId: providerMessageId, headerMessageId: messageId } = await send({
			purpose: input.purpose,
			tenant: tenantName(input.organizationId),
			tags: {
				organization: input.organizationId,
				project: input.projectId ?? "none",
				purpose: input.purpose,
			},
		}));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		await db.insert(tables.emailMessage).values(
			rows.map((row) => ({
				...row,
				status: EmailMessageStatus.FAILED,
				error: reason.slice(0, 1000),
			})),
		);
		logger.error("Email send failed", {
			organizationId: input.organizationId,
			projectId: input.projectId,
			err: error instanceof Error ? error : new Error(reason),
		});
		throw new EmailError("send_failed", "The email could not be sent.");
	}

	// Delivery has succeeded. A log write failure must not turn it into a
	// failed send and make a caller retry an email already handed to the provider.
	try {
		await db
			.insert(tables.emailMessage)
			.values(rows.map((row) => ({ ...row, providerMessageId })));
	} catch (error) {
		logger.error("Could not record a sent email", {
			organizationId: input.organizationId,
			projectId: input.projectId,
			providerMessageId,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	}
	const ids = rows.map((row) => row.id);
	return { id: ids[0], ids, providerMessageId, messageId };
}

/**
 * The only way Ploy sends email on a customer's behalf. Every check covers
 * every recipient before the provider is called, so a refused email reaches
 * nobody. One `email_message` row is stored per recipient.
 */
export async function sendEmail(input: SendEmailInput): Promise<SentEmail> {
	const replyTo = input.replyTo ? parseMailbox(input.replyTo) : null;
	if (input.replyTo && !replyTo) {
		throw new EmailError("invalid_sender", "The reply-to address is invalid.");
	}
	const authorized = await authorizeSend(input);
	const subject = input.subject.slice(0, 998);
	return await deliver(input, authorized, subject, async (common) => {
		return await emailProvider().send({
			from: formatMailbox(authorized.sender),
			to: authorized.to,
			cc: authorized.cc,
			bcc: authorized.bcc,
			replyTo: replyTo ? formatMailbox(replyTo) : undefined,
			subject,
			html: input.html,
			text: input.text,
			headers: input.headers,
			...common,
		});
	});
}

export interface SendRawEmailInput {
	organizationId: string;
	projectId: string | null;
	purpose: EmailPurpose;
	/** Envelope sender on a verified domain of the organization. */
	from: string;
	/** Envelope recipients. */
	to: string[];
	/** For the message log; the raw message carries the real header. */
	subject: string;
	/** The complete MIME message, headers included. */
	raw: Uint8Array;
}

/**
 * Sends a prebuilt MIME message, such as a forwarded email, with the same
 * checks as {@link sendEmail}. The caller is responsible for the message's
 * From header matching `from`.
 */
export async function sendRawEmail(
	input: SendRawEmailInput,
): Promise<SentEmail> {
	const authorized = await authorizeSend(input);
	return await deliver(input, authorized, input.subject, async (common) => {
		return await emailProvider().sendRaw({
			from: authorized.sender.address,
			to: authorized.recipients,
			raw: input.raw,
			...common,
		});
	});
}
