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

import type { EmailPurpose } from "@meetploy/db";

export interface SendEmailInput {
	organizationId: string;
	projectId: string | null;
	purpose: EmailPurpose;
	/** `local@domain` or `Name <local@domain>` on a verified domain of the org. */
	from: string;
	to: string;
	replyTo?: string;
	subject: string;
	html: string;
	text: string;
}

export interface SentEmail {
	id: string;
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
	email: string,
): Promise<void> {
	const suppressed = await db.query.emailSuppression.findFirst({
		where: {
			email: { eq: email },
			OR: [
				{ organizationId: { isNull: true } },
				{ organizationId: { eq: organizationId } },
			],
		},
		columns: { reason: true },
	});
	if (suppressed) {
		throw new EmailError(
			"recipient_suppressed",
			`This address ${suppressed.reason === "complaint" ? "marked earlier mail as spam" : "bounced"} and is no longer emailed.`,
		);
	}
}

/**
 * The only way Ploy sends email on a customer's behalf. Checks, in order:
 * the organization is approved, the sender's domain is verified for it, the
 * recipient is not suppressed, and the daily and per-recipient quotas.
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

	const recipient = parseMailbox(input.to);
	if (!recipient) {
		throw new EmailError("invalid_recipient", "The recipient is invalid.");
	}
	const to = recipient.address.toLowerCase();
	const replyTo = input.replyTo ? parseMailbox(input.replyTo) : null;
	if (input.replyTo && !replyTo) {
		throw new EmailError("invalid_sender", "The reply-to address is invalid.");
	}
	await assertNotSuppressed(input.organizationId, to);

	const scope = input.projectId ?? input.organizationId;
	if (
		!(await consumeDailyQuota(scope, input.purpose, access.projectDailyLimit))
	) {
		throw new EmailError(
			"quota_exceeded",
			"The daily email limit for this project has been reached.",
		);
	}
	if (!(await consumeRecipientQuota(input.organizationId, to))) {
		throw new EmailError(
			"recipient_rate_limited",
			"Too many emails to this address. Try again later.",
		);
	}

	const message = {
		organizationId: input.organizationId,
		projectId: input.projectId,
		emailDomainId: domain.id,
		purpose: input.purpose,
		fromAddress: sender.address,
		toAddress: to,
		subject: input.subject.slice(0, 998),
	};

	let providerMessageId: string;
	try {
		({ messageId: providerMessageId } = await emailProvider().send({
			from: formatMailbox(sender),
			to,
			replyTo: replyTo ? formatMailbox(replyTo) : undefined,
			subject: message.subject,
			html: input.html,
			text: input.text,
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
		await db.insert(tables.emailMessage).values({
			...message,
			status: EmailMessageStatus.FAILED,
			error: reason.slice(0, 1000),
		});
		logger.error("Email send failed", {
			organizationId: input.organizationId,
			projectId: input.projectId,
			err: error instanceof Error ? error : new Error(reason),
		});
		throw new EmailError("send_failed", "The email could not be sent.");
	}

	const [row] = await db
		.insert(tables.emailMessage)
		.values({ ...message, providerMessageId })
		.returning({ id: tables.emailMessage.id });
	return { id: row.id, providerMessageId };
}
