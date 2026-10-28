import {
	and,
	db,
	EmailAccessStatus,
	EmailMessageStatus,
	EmailSuppressionReason,
	eq,
	gte,
	sql,
	tables,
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
	mail: { messageId: string; destination?: string[] };
	bounce?: {
		bounceType: string;
		bouncedRecipients?: { emailAddress: string; diagnosticCode?: string }[];
	};
	complaint?: {
		complainedRecipients?: { emailAddress: string }[];
		complaintFeedbackType?: string;
	};
	reject?: { reason?: string };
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

	const message = await db.query.emailMessage.findFirst({
		where: { providerMessageId: { eq: event.mail.messageId } },
		columns: { id: true, organizationId: true, status: true },
	});
	if (!message) {
		logger.info("SES event for an unknown message", {
			eventType: event.eventType,
			messageId: event.mail.messageId,
		});
		return;
	}

	// Delivery never overrides a bounce or complaint that arrived first.
	if (
		status !== EmailMessageStatus.DELIVERED ||
		message.status === EmailMessageStatus.SENT
	) {
		await db
			.update(tables.emailMessage)
			.set({
				status,
				error:
					event.reject?.reason ??
					event.bounce?.bouncedRecipients?.[0]?.diagnosticCode ??
					null,
			})
			.where(eq(tables.emailMessage.id, message.id));
	}

	if (event.eventType === "Bounce") {
		await suppress(
			(event.bounce?.bouncedRecipients ?? []).map((r) => r.emailAddress),
			null,
			EmailSuppressionReason.BOUNCE,
			event.bounce?.bouncedRecipients?.[0]?.diagnosticCode ?? null,
		);
	}
	if (event.eventType === "Complaint") {
		await suppress(
			(event.complaint?.complainedRecipients ?? []).map((r) => r.emailAddress),
			message.organizationId,
			EmailSuppressionReason.COMPLAINT,
			event.complaint?.complaintFeedbackType ?? null,
		);
	}
	if (event.eventType === "Bounce" || event.eventType === "Complaint") {
		await enforceReputation(message.organizationId);
	}
}
