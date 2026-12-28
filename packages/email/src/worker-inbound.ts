import { formatMailbox, parseMailbox } from "@/addresses.js";
import { EmailError } from "@/errors.js";
import { isInboxAddress } from "@/inbox.js";
import {
	decodeHeaderWords,
	messageHeader,
	replyReferences,
	rewriteForwardedMessage,
} from "@/mime.js";
import { createReplyRelay, deleteReplyRelay } from "@/reply-relay.js";
import { sendEmail, sendRawEmail } from "@/send.js";

import { EmailPurpose } from "@meetploy/db";
import {
	MAX_FORWARD_EMAIL_BYTES,
	parseEmailHeaders,
	parseWorkerEmail,
	tagEmailSubject,
	WorkerEmailError,
} from "@meetploy/shared";

import type { tables } from "@meetploy/db";
import type { Mailbox } from "@meetploy/shared";

type InboundRow = Pick<
	typeof tables.emailInbound.$inferSelect,
	| "id"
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
function replyMailbox(row: InboundRow): Mailbox {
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
	return mailbox;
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
				to: replyMailbox(row).address,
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
 *
 * With `relayReplies`, Reply-To is a private relay address instead, To is the
 * forward target and Cc is dropped: the target's reply goes back through Ploy
 * and on to the original sender, from the address the email was received at.
 *
 * With `subjectTag`, the subject starts with the sender replies go to, e.g.
 * `[Jane <jane@example.com>]`. Relayed replies have the tag removed.
 */
export async function forwardInboundEmail(
	row: InboundRow & { projectId: string },
	input: {
		rcptTo: string;
		raw: Uint8Array;
		headers: unknown;
		relayReplies?: boolean;
		subjectTag?: boolean;
	},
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
	const from = formatMailbox({ ...recipient, name });
	const rawSubject = messageHeader(input.raw, "subject");
	const subject = input.subjectTag
		? tagEmailSubject(
				rawSubject === null ? row.subject : decodeHeaderWords(rawSubject),
				replyMailbox(row),
			)
		: (rawSubject ?? row.subject);
	const newSubject = input.subjectTag ? subject : undefined;

	if (!input.relayReplies) {
		const sent = await sendRawEmail({
			inboundId: row.id,
			organizationId: row.organizationId,
			projectId: row.projectId,
			purpose: EmailPurpose.WORKER,
			from,
			to: [target.address],
			subject,
			raw: rewriteForwardedMessage(input.raw, {
				from,
				replyTo: original ? formatMailbox(original) : null,
				subject: newSubject,
				headers,
			}),
		});
		return { id: sent.id };
	}

	const parentId = threadId(row.messageId);
	const relay = await createReplyRelay({
		organizationId: row.organizationId,
		projectId: row.projectId,
		receivedAt: row.recipient,
		replier: target.address,
		recipient: replyMailbox(row),
		inReplyTo: parentId,
		references: replyReferences(input.raw, parentId),
	});
	const relayFrom = formatMailbox({
		...recipient,
		address: relay.address,
		name,
	});
	try {
		const sent = await sendRawEmail({
			inboundId: row.id,
			organizationId: row.organizationId,
			projectId: row.projectId,
			purpose: EmailPurpose.WORKER,
			from: relayFrom,
			to: [target.address],
			subject,
			raw: rewriteForwardedMessage(input.raw, {
				from: relayFrom,
				replyTo: relay.address,
				to: target.address,
				subject: newSubject,
				headers,
			}),
		});
		return { id: sent.id };
	} catch (error) {
		await deleteReplyRelay(relay.id);
		throw error;
	}
}
