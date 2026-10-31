import { queueOwnerFailure, queueSenderFailure } from "@/delivery-failures.js";

import {
	and,
	db,
	EmailAccessStatus,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailSuppressionReason,
	eq,
	gte,
	sql,
	tables,
	inArray,
	or,
	ne,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

/** Rates above these pause an organization until someone reviews it. */
export const MAX_BOUNCE_RATE = 0.02;
export const MAX_COMPLAINT_RATE = 0.0005;
/** Too few sends make a rate meaningless; below this only counts matter. */
const MIN_SENDS_FOR_BOUNCE_RATE = 50;
const MIN_COMPLAINTS = 2;
const RATE_WINDOW_DAYS = 7;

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

async function suppress(
	emails: string[],
	organizationId: string | null,
	reason: EmailSuppressionReason,
	detail: string | null,
): Promise<void> {
	if (emails.length === 0) {
		return;
	}
	await db
		.insert(tables.emailSuppression)
		.values(
			emails.map((email) => ({
				email: email.toLowerCase(),
				organizationId,
				reason,
				detail: detail?.slice(0, 1000) ?? null,
			})),
		)
		.onConflictDoNothing();
}

/**
 * Pauses an organization whose bounce or complaint rate over the last week
 * puts the shared SES account at risk. An admin re-approves it after review.
 */
async function enforceReputation(organizationId: string): Promise<void> {
	const since = new Date(Date.now() - RATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
	const [stats] = await db
		.select({
			total: sql<number>`count(*)::int`,
			bounced: sql<number>`count(*) filter (where ${tables.emailMessage.status} = ${EmailMessageStatus.BOUNCED})::int`,
			complained: sql<number>`count(*) filter (where ${tables.emailMessage.status} = ${EmailMessageStatus.COMPLAINED})::int`,
		})
		.from(tables.emailMessage)
		.where(
			and(
				eq(tables.emailMessage.organizationId, organizationId),
				gte(tables.emailMessage.createdAt, since),
			),
		);
	if (!stats || stats.total === 0) {
		return;
	}

	const bounceRate = stats.bounced / stats.total;
	const complaintRate = stats.complained / stats.total;
	const reason =
		stats.total >= MIN_SENDS_FOR_BOUNCE_RATE && bounceRate > MAX_BOUNCE_RATE
			? `bounce rate ${(bounceRate * 100).toFixed(1)}%`
			: stats.complained >= MIN_COMPLAINTS && complaintRate > MAX_COMPLAINT_RATE
				? `complaint rate ${(complaintRate * 100).toFixed(2)}%`
				: null;
	if (!reason) {
		return;
	}

	const paused = await db
		.update(tables.emailAccess)
		.set({
			status: EmailAccessStatus.SUSPENDED,
			reviewNote: `Paused automatically: ${reason} over the last ${RATE_WINDOW_DAYS} days. Contact support to resume sending.`,
			reviewedAt: new Date(),
			reviewedByUserId: null,
		})
		.where(
			and(
				eq(tables.emailAccess.organizationId, organizationId),
				eq(tables.emailAccess.status, EmailAccessStatus.APPROVED),
			),
		)
		.returning({ id: tables.emailAccess.id });
	if (paused.length > 0) {
		logger.warn("Paused email sending for organization", {
			organizationId,
			reason,
			...stats,
		});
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
		})
		.from(tables.emailMessage)
		.where(
			and(
				or(
					eq(tables.emailMessage.providerMessageId, event.mail.messageId),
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

	// Guard in SQL, not against a stale snapshot: concurrent/reordered delivery
	// must never override a permanent failure or complaint.
	await db
		.update(tables.emailMessage)
		.set({
			status,
			providerMessageId: event.mail.messageId,
			error:
				event.reject?.reason ??
				event.bounce?.bouncedRecipients?.[0]?.diagnosticCode ??
				null,
		})
		.where(
			and(
				inArray(
					tables.emailMessage.id,
					messages.map((message) => message.id),
				),
				status === EmailMessageStatus.DELIVERED
					? eq(tables.emailMessage.status, EmailMessageStatus.SENT)
					: status !== EmailMessageStatus.COMPLAINED
						? ne(tables.emailMessage.status, EmailMessageStatus.COMPLAINED)
						: undefined,
			),
		);

	const { organizationId } = messages[0];
	if (event.eventType === "Bounce") {
		await suppress(
			recipients,
			null,
			EmailSuppressionReason.BOUNCE,
			event.bounce?.bouncedRecipients?.[0]?.diagnosticCode ?? null,
		);
	}
	if (event.eventType === "Complaint") {
		await suppress(
			recipients,
			organizationId,
			EmailSuppressionReason.COMPLAINT,
			event.complaint?.complaintFeedbackType ?? null,
		);
	}
	if (event.eventType === "Bounce" || event.eventType === "Complaint") {
		await enforceReputation(organizationId);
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
						status: EmailInboundStatus.FAILED,
						nextAttemptAt: null,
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
