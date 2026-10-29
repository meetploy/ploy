import { formatMailbox, parseMailbox } from "@/addresses.js";
import { EmailError } from "@/errors.js";
import { isInboxAddress } from "@/inbox.js";
import { messageHeader, rewriteForwardedMessage } from "@/mime.js";
import { sendEmail, sendRawEmail } from "@/send.js";

import { EmailPurpose } from "@meetploy/db";
import {
	MAX_FORWARD_EMAIL_BYTES,
	parseEmailHeaders,
	parseWorkerEmail,
	WorkerEmailError,
} from "@meetploy/shared";

import type { tables } from "@meetploy/db";

type InboundRow = Pick<
	typeof tables.emailInbound.$inferSelect,
	| "organizationId"
	| "projectId"
	| "recipient"
	| "envelopeFrom"
	| "fromAddress"
	| "replyTo"
	| "messageId"
	| "subject"
>;

function workerError(error: unknown): never {
	if (error instanceof WorkerEmailError) {
		throw new EmailError(error.code, error.message);
	}
	throw error;
}

/** Inbox addresses only receive: nothing is ever sent from them. */
function assertSendsFromRecipient(row: InboundRow, action: string): void {
	if (isInboxAddress(row.recipient)) {
		throw new EmailError(
			"invalid_sender",
			`Email received at an inbox address cannot be ${action}. Receive at an address on your ploy.email or custom domain to send from it.`,
		);
	}
}

/** A Message-ID usable in In-Reply-To and References, or null. */
function threadId(messageId: string | null): string | null {
	return messageId && /^<[^<>\s]+>$/.test(messageId) ? messageId : null;
}

/** Who a reply goes to: Reply-To, then From, then the envelope sender. */
function replyRecipient(row: InboundRow): string {
	const mailbox =
		(row.replyTo ? parseMailbox(row.replyTo) : null) ??
		(row.fromAddress ? parseMailbox(row.fromAddress) : null) ??
		parseMailbox(row.envelopeFrom);
	if (!mailbox) {
		throw new EmailError(
			"invalid_recipient",
			"The received email has no address to reply to.",
		);
	}
	return mailbox.address;
}

/**
 * Replies to a received email from the address it was received at, threaded
 * on the original Message-ID. Everything about the original comes from the
 * stored row, not from worker code.
 */
export async function replyToInboundEmail(
	row: InboundRow & { projectId: string },
	options: unknown,
): Promise<{ id: string; messageId: string }> {
	assertSendsFromRecipient(row, "replied to");
	const input = typeof options === "object" && options !== null ? options : {};
	const originalSubject = row.subject.trim();
	const defaultSubject = /^re:/i.test(originalSubject)
		? originalSubject
		: `Re: ${originalSubject}`.trim();
	const parentId = threadId(row.messageId);
	let email;
	try {
		email = parseWorkerEmail(
			{
				subject: defaultSubject,
				...input,
				from: row.recipient,
				to: replyRecipient(row),
				cc: undefined,
				bcc: undefined,
				replyTo: undefined,
				headers: parentId
					? { "In-Reply-To": parentId, References: parentId }
					: undefined,
			},
			{ defaultFrom: null, allowedFrom: [], receive: [] },
		);
	} catch (error) {
		workerError(error);
	}
	const sent = await sendEmail({
		organizationId: row.organizationId,
		projectId: row.projectId,
		purpose: EmailPurpose.WORKER,
		from: email.from.address,
		to: email.to,
		subject: email.subject,
		html: email.html,
		text: email.text,
		headers: email.headers,
	});
	return { id: sent.id, messageId: sent.messageId };
}

/**
 * Forwards a received email. The message is sent from the address it was
 * received at (so it passes SPF and DMARC), with the original sender as
 * Reply-To. The raw message comes from the worker, which received it from
 * Ploy; the sender is pinned to the project's own receiving address, so this
 * allows nothing `send()` does not.
 */
export async function forwardInboundEmail(
	row: InboundRow & { projectId: string },
	input: { rcptTo: string; raw: Uint8Array; headers: unknown },
): Promise<{ id: string }> {
	assertSendsFromRecipient(row, "forwarded");
	if (input.raw.byteLength > MAX_FORWARD_EMAIL_BYTES) {
		throw new EmailError(
			"invalid_request",
			"Messages larger than 10 MB cannot be forwarded.",
		);
	}
	const target = parseMailbox(input.rcptTo);
	if (!target) {
		throw new EmailError(
			"invalid_recipient",
			`The forwarding address is invalid: ${input.rcptTo}`,
		);
	}
	let headers: Record<string, string>;
	try {
		headers = parseEmailHeaders(input.headers);
	} catch (error) {
		workerError(error);
	}

	const original = row.fromAddress ? parseMailbox(row.fromAddress) : null;
	const name =
		`${original?.name ?? original?.address ?? row.envelopeFrom} via Ploy`
			.replace(/[\r\n<>"]+/g, " ")
			.trim();
	const recipient = parseMailbox(row.recipient);
	if (!recipient) {
		throw new EmailError("invalid_sender", "The receiving address is invalid.");
	}
	const raw = rewriteForwardedMessage(input.raw, {
		from: formatMailbox({ ...recipient, name }),
		replyTo: original ? formatMailbox(original) : null,
		headers,
	});
	const sent = await sendRawEmail({
		organizationId: row.organizationId,
		projectId: row.projectId,
		purpose: EmailPurpose.WORKER,
		from: recipient.address,
		to: [target.address],
		subject: messageHeader(input.raw, "subject") ?? row.subject,
		raw,
	});
	return { id: sent.id };
}
