import {
	anonymousIdentity,
	endedInboundTimes,
	hashedMessageId,
} from "@/anonymous-email.js";
import { queueOwnerFailure, queueSenderFailure } from "@/delivery-failures.js";
import { enforceReputation } from "@/reputation.js";
import { autoBlockBouncingSignupDomains } from "@/signup-domain-autoblock.js";
import {
	forgetLateSuppression,
	liftedSinceSent,
	lockAddresses,
} from "@/suppression-lifts.js";

import {
	and,
	db,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	tables,
	inArray,
	or,
	ne,
	sql,
} from "@meetploy/db";
import { anonymousRowSql } from "@meetploy/db/anonymous-rows";
import { logger } from "@meetploy/logger";

/** The parts of an SES event-publishing record Ploy reads. */
export interface SesEvent {
	eventType: string;
	mail: {
		messageId: string;
		destination?: string[];
		tags?: Record<string, string[]>;
	};
	bounce?: {
		bounceType: string;
		bounceSubType?: string;
		bouncedRecipients?: { emailAddress: string; diagnosticCode?: string }[];
	};
	complaint?: {
		complainedRecipients?: { emailAddress: string }[];
		complaintFeedbackType?: string;
	};
	delivery?: { recipients?: string[] };
	reject?: { reason?: string };
}

/**
 * Subtype of the "permanent bounce" SES reports for an address on its own
 * account-level list. It dropped the message without trying the mailbox.
 */
const REFUSED_BY_PROVIDER = "OnAccountSuppressionList";

/**
 * Recipients an event is about. Rejects and rendering failures concern the
 * whole message; an empty list means every recipient.
 */
function eventRecipients(event: SesEvent): string[] {
	const addresses =
		event.eventType === "Bounce"
			? (event.bounce?.bouncedRecipients ?? []).map((r) => r.emailAddress)
			: event.eventType === "Complaint"
				? (event.complaint?.complainedRecipients ?? []).map(
						(r) => r.emailAddress,
					)
				: event.eventType === "Delivery"
					? (event.delivery?.recipients ?? [])
					: [];
	return addresses.map((address) => address.trim().toLowerCase());
}

const STATUS_BY_EVENT: Record<string, EmailMessageStatus> = {
	Delivery: EmailMessageStatus.DELIVERED,
	Bounce: EmailMessageStatus.BOUNCED,
	Complaint: EmailMessageStatus.COMPLAINED,
	Reject: EmailMessageStatus.REJECTED,
	RenderingFailure: EmailMessageStatus.FAILED,
};

/** What each recipient's own server said, by address. */
function bounceTexts(event: SesEvent): Map<string, string | null> {
	return new Map(
		(event.bounce?.bouncedRecipients ?? []).map((recipient) => [
			recipient.emailAddress.trim().toLowerCase(),
			recipient.diagnosticCode ?? null,
		]),
	);
}

/**
 * Blocks the recipients. One whose block was lifted after the message was sent
 * is left alone: the event is late and says nothing about the address now.
 */
async function suppress(input: {
	recipients: string[];
	messageIds: string[];
	providerMessageId: string;
	/** Null blocks the address for every organization. */
	organizationId: string | null;
	reason: EmailSuppressionReason;
	detail: (email: string) => string | null;
	providerRefused?: boolean;
	/** The email must not tell its exact time, so neither may the block. */
	anonymous: boolean;
}): Promise<void> {
	const { organizationId, reason } = input;
	const emails = [...new Set(input.recipients)];
	if (emails.length === 0) {
		return;
	}
	const suppression = tables.emailSuppression;
	const late = await db.transaction(async (tx) => {
		await lockAddresses(tx, emails);
		const lifted = await liftedSinceSent(
			tx,
			input.messageIds,
			reason,
			organizationId,
		);
		const blocked = emails.filter((email) => !lifted.has(email));
		if (blocked.length > 0) {
			await tx
				.insert(suppression)
				.values(
					blocked.map((email) => ({
						...anonymousIdentity(input.anonymous),
						email,
						organizationId,
						reason,
						detail: input.detail(email)?.slice(0, 1000) ?? null,
						providerRefused: input.providerRefused ?? false,
					})),
				)
				// An earlier block keeps its time and text, unless the mailbox
				// was not even tried for it and now bounced for real.
				.onConflictDoUpdate({
					target: [suppression.email, suppression.organizationId],
					set: {
						createdAt: sql`excluded.created_at`,
						detail: sql`excluded.detail`,
						providerRefused: false,
					},
					setWhere: sql`${suppression.providerRefused} and not excluded.provider_refused`,
				});
		}
		return [...lifted];
	});
	for (const email of late) {
		await forgetLateSuppression(email, input.providerMessageId);
	}
}

/** Applies one SES delivery event: message status, suppression and reputation. */
export async function handleSesEvent(event: SesEvent): Promise<void> {
	const status = STATUS_BY_EVENT[event.eventType];
	if (!status) {
		return;
	}
	if (
		event.eventType === "Bounce" &&
		event.bounce?.bounceType !== "Permanent"
	) {
		return;
	}

	const recipients = eventRecipients(event);
	const correlation = event.mail.tags?.ploy_message;
	const organization = event.mail.tags?.organization;
	// Only our server generates these tags. SNS authenticates the SES event;
	// require the matching organization and pending ID for the early-event path.
	const pending =
		correlation?.length === 1 && organization?.length === 1
			? and(
					eq(
						tables.emailMessage.providerMessageId,
						`pending:${correlation[0]}`,
					),
					eq(tables.emailMessage.organizationId, organization[0]),
				)
			: undefined;
	const messages = await db
		.select({
			id: tables.emailMessage.id,
			organizationId: tables.emailMessage.organizationId,
			inboundId: tables.emailMessage.inboundId,
			purpose: tables.emailMessage.purpose,
			toAddress: tables.emailMessage.toAddress,
			anonymous: anonymousRowSql(tables.emailMessage),
		})
		.from(tables.emailMessage)
		.where(
			and(
				or(
					inArray(tables.emailMessage.providerMessageId, [
						event.mail.messageId,
						hashedMessageId(event.mail.messageId),
					]),
					pending,
				),
				recipients.length > 0
					? inArray(tables.emailMessage.toAddress, recipients)
					: undefined,
				organization?.length === 1
					? eq(tables.emailMessage.organizationId, organization[0])
					: undefined,
			),
		);
	if (messages.length === 0) {
		logger.info("SES event for an unknown message", {
			eventType: event.eventType,
			messageId: event.mail.messageId,
		});
		return;
	}

	const texts = bounceTexts(event);
	const idsByError = new Map<string | null, string[]>();
	for (const message of messages) {
		const error = event.reject?.reason ?? texts.get(message.toAddress) ?? null;
		idsByError.set(error, [...(idsByError.get(error) ?? []), message.id]);
	}
	// Guard in SQL, not against a stale snapshot: concurrent/reordered delivery
	// must never override a permanent failure or complaint.
	for (const [error, ids] of idsByError) {
		await db
			.update(tables.emailMessage)
			.set({
				status,
				providerMessageId: sql`case when ${anonymousRowSql(tables.emailMessage)}
					then ${hashedMessageId(event.mail.messageId)}
					else ${event.mail.messageId} end`,
				error,
			})
			.where(
				and(
					inArray(tables.emailMessage.id, ids),
					status === EmailMessageStatus.DELIVERED
						? eq(tables.emailMessage.status, EmailMessageStatus.SENT)
						: status !== EmailMessageStatus.COMPLAINED
							? ne(tables.emailMessage.status, EmailMessageStatus.COMPLAINED)
							: undefined,
				),
			);
	}

	const { organizationId } = messages[0];
	const suppression = {
		recipients,
		messageIds: messages.map((message) => message.id),
		providerMessageId: event.mail.messageId,
		anonymous: messages.some((message) => message.anonymous),
	};
	if (event.eventType === "Bounce") {
		await suppress({
			...suppression,
			organizationId: null,
			reason: EmailSuppressionReason.BOUNCE,
			detail: (email) => texts.get(email) ?? null,
			providerRefused: event.bounce?.bounceSubType === REFUSED_BY_PROVIDER,
		});
	}
	if (event.eventType === "Complaint") {
		await suppress({
			...suppression,
			organizationId,
			reason: EmailSuppressionReason.COMPLAINT,
			detail: () => event.complaint?.complaintFeedbackType ?? null,
		});
	}
	if (event.eventType === "Bounce" || event.eventType === "Complaint") {
		await enforceReputation(organizationId);
	}
	// Sign-up emails to invented addresses on throwaway domains.
	if (
		event.eventType === "Bounce" &&
		messages.some((message) => message.purpose === EmailPurpose.AUTH)
	) {
		await autoBlockBouncingSignupDomains(organizationId, recipients);
	}

	if (["Bounce", "Reject", "RenderingFailure"].includes(event.eventType)) {
		const inboundIds = [
			...new Set(
				messages.flatMap((message) =>
					message.inboundId ? [message.inboundId] : [],
				),
			),
		];
		for (const inboundId of inboundIds) {
			await db.transaction(async (tx) => {
				const failed = await tx
					.update(tables.emailInbound)
					.set({
						...endedInboundTimes(),
						status: EmailInboundStatus.FAILED,
						error: "The forwarded message could not be delivered.",
					})
					.where(
						and(
							eq(tables.emailInbound.id, inboundId),
							eq(tables.emailInbound.organizationId, organizationId),
							inArray(tables.emailInbound.status, [
								EmailInboundStatus.RECEIVED,
								EmailInboundStatus.DELIVERED,
							]),
						),
					)
					.returning({ id: tables.emailInbound.id });
				if (failed.length > 0) {
					await queueOwnerFailure(inboundId, tx);
				}
				const original = await tx.query.emailInbound.findFirst({
					where: {
						id: inboundId,
						organizationId,
						status: EmailInboundStatus.FAILED,
					},
					columns: { id: true },
				});
				if (original) {
					await queueSenderFailure(inboundId, "delivery_failed", tx);
				}
			});
		}
	}
}
