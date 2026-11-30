import { formatMailbox, parseMailbox } from "@/addresses.js";
import { EmailError } from "@/errors.js";
import { isInboxAddress } from "@/inbox.js";
import {
	buildRelayedReply,
	decodeHeaderWords,
	isAutomaticMessage,
	messageHeader,
	messageIds,
} from "@/mime.js";
import { sendRawEmail } from "@/send.js";

import { db, EmailPurpose, eq, lowercaseId, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { removeEmailSubjectTag, untaggedEmailAddress } from "@meetploy/shared";

import type { InboundNotification } from "@/inbound.js";
import type { SentEmail } from "@/send.js";
import type { Mailbox } from "@meetploy/shared";

/** A relay address stops working this long after it was last used. */
export const REPLY_RELAY_DAYS = 30;
/** Message-IDs a relay keeps for the References of relayed replies. */
const MAX_RELAY_REFERENCES = 20;
const RELAY_ADDRESS = /^[^@+\s]+\+ploy-[0-9a-f]{20}@[^@\s]+$/;
/** RFC 5321 limit of the part before the `@`. */
const MAX_LOCAL_PART = 64;

type ReplyRelay = typeof tables.emailReplyRelay.$inferSelect;

function relayExpiry(): Date {
	return new Date(Date.now() + REPLY_RELAY_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Whether `address` is a relay address (`support+ploy-<token>@acme.com`).
 * Mail to it never reaches a worker: it is relayed or dropped.
 */
export function isReplyRelayAddress(address: string): boolean {
	const normalized = address.trim().toLowerCase();
	return RELAY_ADDRESS.test(normalized) && !isInboxAddress(normalized);
}

/** The relay behind `address`, unless it has expired. */
export async function findReplyRelay(
	address: string,
): Promise<ReplyRelay | undefined> {
	const relay = await db.query.emailReplyRelay.findFirst({
		where: {
			address: { eq: address.trim().toLowerCase() },
			expiresAt: { gt: new Date() },
		},
		with: { project: { columns: { organizationId: true } } },
	});
	return relay?.project?.organizationId === relay?.organizationId
		? relay
		: undefined;
}

/** The project's `email.from` display name, when it sends from `address`. */
async function senderName(
	projectId: string,
	address: string,
): Promise<string | null> {
	const binding = await db.query.projectEmailBinding.findFirst({
		where: { projectId: { eq: projectId } },
		columns: { fromAddress: true },
	});
	const from = binding?.fromAddress ? parseMailbox(binding.fromAddress) : null;
	return from &&
		untaggedEmailAddress(from.address) === untaggedEmailAddress(address)
		? from.name
		: null;
}

/**
 * Creates a private address next to `receivedAt` whose mail from `replier` is
 * relayed to `recipient`, sent from `receivedAt` and threaded on the original.
 */
export async function createReplyRelay(input: {
	organizationId: string;
	projectId: string;
	receivedAt: string;
	replier: string;
	recipient: Mailbox;
	inReplyTo: string | null;
	references: string[];
}): Promise<ReplyRelay> {
	const base = untaggedEmailAddress(input.receivedAt);
	const at = base.lastIndexOf("@");
	if (base.slice(0, at).includes("+")) {
		throw new EmailError(
			"invalid_request",
			"Replies cannot be relayed for an address that starts with +.",
		);
	}
	const local = `${base.slice(0, at)}+ploy-${lowercaseId()}`;
	if (local.length > MAX_LOCAL_PART) {
		throw new EmailError(
			"invalid_request",
			"The receiving address is too long to relay replies through.",
		);
	}
	const sender = parseMailbox(input.receivedAt);
	if (!sender) {
		throw new EmailError("invalid_sender", "The receiving address is invalid.");
	}
	const [relay] = await db
		.insert(tables.emailReplyRelay)
		.values({
			organizationId: input.organizationId,
			projectId: input.projectId,
			address: `${local}${base.slice(at)}`,
			sender: formatMailbox({
				...sender,
				name: await senderName(input.projectId, sender.address),
			}),
			replier: input.replier.toLowerCase(),
			recipient: formatMailbox(input.recipient),
			inReplyTo: input.inReplyTo,
			references: input.references.join(" "),
			expiresAt: relayExpiry(),
		})
		.returning();
	return relay;
}

export async function deleteReplyRelay(id: string): Promise<void> {
	await db
		.delete(tables.emailReplyRelay)
		.where(eq(tables.emailReplyRelay.id, id));
}

/**
 * Why mail to a relay address must not be relayed, or null. Only the forward
 * target may reply, and only with mail its domain authenticates: DMARC passes,
 * or SPF passes for the From domain itself.
 */
export function replyRelayRefusal(
	notification: Pick<InboundNotification, "from" | "source" | "spf" | "dmarc">,
	relay: Pick<ReplyRelay, "replier">,
): string | null {
	const from = notification.from ? parseMailbox(notification.from) : null;
	if (from?.address.toLowerCase() !== relay.replier) {
		return "Only the address the email was forwarded to can reply through this address.";
	}
	if (notification.dmarc === "PASS") {
		return null;
	}
	const envelope = parseMailbox(notification.source);
	if (
		notification.spf === "PASS" &&
		envelope?.domain.toLowerCase() === from.domain.toLowerCase()
	) {
		return null;
	}
	if (!notification.spf && !notification.dmarc) {
		logger.warn(
			"Relayed reply without SPF and DMARC verdicts; is scanning enabled on the SES receipt rule?",
		);
	}
	return "The reply failed sender authentication (DMARC or SPF).";
}

/**
 * Relays a reply received at a relay address to the original sender, from the
 * address the original was received at. Returns why it was dropped instead,
 * or throws an `EmailError` when sending is refused.
 */
export async function relayReply(
	row: { id?: string; organizationId: string; recipient: string },
	raw: Uint8Array,
): Promise<{ dropped: string } | { sent: SentEmail }> {
	const relay = await findReplyRelay(row.recipient);
	if (relay?.organizationId !== row.organizationId) {
		return { dropped: "The reply address has expired." };
	}
	if (isAutomaticMessage(raw)) {
		return { dropped: "Automatic replies are not relayed." };
	}
	const sender = parseMailbox(relay.sender);
	const recipient = parseMailbox(relay.recipient);
	if (!sender || !recipient) {
		return { dropped: "The reply address is invalid." };
	}
	const references = messageIds(relay.references);
	const subject = decodeHeaderWords(messageHeader(raw, "subject") ?? "");
	const untagged = removeEmailSubjectTag(subject, recipient.address);
	const sent = await sendRawEmail({
		inboundId: row.id,
		organizationId: relay.organizationId,
		projectId: relay.projectId,
		purpose: EmailPurpose.WORKER,
		from: sender.address,
		to: [recipient.address],
		subject: untagged,
		raw: buildRelayedReply(raw, {
			from: relay.sender,
			to: relay.recipient,
			inReplyTo: relay.inReplyTo,
			references,
			subject: untagged === subject ? undefined : untagged,
		}),
	});
	// The reply is sent: a failed bookkeeping update must not make the job
	// retry and send it twice.
	try {
		const sentId = messageIds(sent.messageId)[0] ?? null;
		await db
			.update(tables.emailReplyRelay)
			.set({
				expiresAt: relayExpiry(),
				inReplyTo: sentId ?? relay.inReplyTo,
				references: [...new Set([...references, ...messageIds(sentId)])]
					.slice(-MAX_RELAY_REFERENCES)
					.join(" "),
			})
			.where(eq(tables.emailReplyRelay.id, relay.id));
	} catch (error) {
		logger.warn("Could not update a reply relay after relaying", {
			relayId: relay.id,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	}
	return { sent };
}
