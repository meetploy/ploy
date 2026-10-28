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
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { MAX_WORKER_EMAIL_RECIPIENTS } from "@meetploy/shared";

import type { EmailPurpose } from "@meetploy/db";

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
function parseRecipients(input: SendEmailInput): {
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

/**
 * The only way Ploy sends email on a customer's behalf. Checks, in order:
 * the organization is approved, the sender's domain is verified for it, no
 * recipient is suppressed, and the daily and per-recipient quotas. Every
 * check covers every recipient before the provider is called, so a refused
 * email reaches nobody. One `email_message` row is stored per recipient.
 */
export async function sendEmail(input: SendEmailInput): Promise<SentEmail> {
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
	const replyTo = input.replyTo ? parseMailbox(input.replyTo) : null;
	if (input.replyTo && !replyTo) {
		throw new EmailError("invalid_sender", "The reply-to address is invalid.");
	}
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

	const subject = input.subject.slice(0, 998);
	const rows = recipients.map((toAddress) => ({
		organizationId: input.organizationId,
		projectId: input.projectId,
		emailDomainId: domain.id,
		purpose: input.purpose,
		fromAddress: sender.address,
		toAddress,
		subject,
	}));

	let providerMessageId: string;
	try {
		({ messageId: providerMessageId } = await emailProvider().send({
			from: formatMailbox(sender),
			to,
			cc,
			bcc,
			replyTo: replyTo ? formatMailbox(replyTo) : undefined,
			subject,
			html: input.html,
			text: input.text,
			headers: input.headers,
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

	const inserted = await db
		.insert(tables.emailMessage)
		.values(rows.map((row) => ({ ...row, providerMessageId })))
		.returning({ id: tables.emailMessage.id });
	const ids = inserted.map((row) => row.id);
	return { id: ids[0], ids, providerMessageId };
}
