import { notifyEmailAccessSuspended } from "@/suspension-notifications.js";

import {
	and,
	db,
	desc,
	EmailAccessStatus,
	EmailMessageStatus,
	eq,
	gte,
	inArray,
	isNull,
	or,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { EmailSuppressionReason } from "@meetploy/db";

/** Rates above these pause an organization until someone reviews it. */
export const MAX_BOUNCE_RATE = 0.02;
export const MAX_COMPLAINT_RATE = 0.0005;
/** Too few sends make a rate meaningless; below this only counts matter. */
export const MIN_SENDS_FOR_BOUNCE_RATE = 50;
const MIN_COMPLAINTS = 2;
export const RATE_WINDOW_DAYS = 7;

export interface EmailReputation {
	/** Start of the measured window: a week ago, or the last approval if later. */
	since: Date;
	windowDays: number;
	sent: number;
	bounced: number;
	complained: number;
	/** Null until anything was sent in the window. */
	bounceRate: number | null;
	complaintRate: number | null;
	maxBounceRate: number;
	maxComplaintRate: number;
	minSendsForBounceRate: number;
}

/**
 * Bounce and complaint rates the automatic pause is judged on. A person
 * approving (or resuming) the organization starts a fresh window, so bounces
 * that were already reviewed cannot pause it again.
 */
export async function getEmailReputation(
	organizationId: string,
): Promise<EmailReputation> {
	const access = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: organizationId } },
		columns: { status: true, reviewedAt: true, reviewedByUserId: true },
	});
	const weekAgo = new Date(Date.now() - RATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
	const approvedAt =
		access?.status === EmailAccessStatus.APPROVED &&
		access.reviewedByUserId &&
		access.reviewedAt
			? access.reviewedAt
			: null;
	const since = approvedAt && approvedAt > weekAgo ? approvedAt : weekAgo;

	const [stats] = await db
		.select({
			sent: sql<number>`count(*)::int`,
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
	const sent = stats?.sent ?? 0;
	const bounced = stats?.bounced ?? 0;
	const complained = stats?.complained ?? 0;
	return {
		since,
		windowDays: RATE_WINDOW_DAYS,
		sent,
		bounced,
		complained,
		bounceRate: sent > 0 ? bounced / sent : null,
		complaintRate: sent > 0 ? complained / sent : null,
		maxBounceRate: MAX_BOUNCE_RATE,
		maxComplaintRate: MAX_COMPLAINT_RATE,
		minSendsForBounceRate: MIN_SENDS_FOR_BOUNCE_RATE,
	};
}

/** Why the reputation warrants a pause, or null when it does not. */
export function reputationPauseReason(
	reputation: EmailReputation,
): string | null {
	const { sent, bounced, complained } = reputation;
	if (sent === 0) {
		return null;
	}
	if (sent >= MIN_SENDS_FOR_BOUNCE_RATE && bounced / sent > MAX_BOUNCE_RATE) {
		return `bounce rate ${((bounced / sent) * 100).toFixed(1)}%`;
	}
	if (complained >= MIN_COMPLAINTS && complained / sent > MAX_COMPLAINT_RATE) {
		return `complaint rate ${((complained / sent) * 100).toFixed(2)}%`;
	}
	return null;
}

/**
 * Pauses an organization whose bounce or complaint rate puts the shared SES
 * account at risk, and tells its owners and Ploy's admins. An admin resumes it
 * after review.
 */
export async function enforceReputation(organizationId: string): Promise<void> {
	const reputation = await getEmailReputation(organizationId);
	const reason = reputationPauseReason(reputation);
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
	if (paused.length === 0) {
		return;
	}
	logger.warn("Paused email sending for organization", {
		organizationId,
		reason,
		sent: reputation.sent,
		bounced: reputation.bounced,
		complained: reputation.complained,
	});
	// Only the request that made the transition notifies, so each pause alerts once.
	await notifyEmailAccessSuspended(organizationId, reason, reputation);
}

export interface BlockedAddress {
	email: string;
	reason: EmailSuppressionReason;
	detail: string | null;
	createdAt: Date;
}

/**
 * Addresses Ploy refuses to send this organization's email to: its own
 * complaints and manual blocks, plus permanent bounces of mail it sent.
 * Bounces are blocked platform-wide, but an organization only sees the ones
 * its own email caused.
 */
export async function listBlockedAddresses(
	organizationId: string,
	limit = 100,
): Promise<{ total: number; addresses: BlockedAddress[] }> {
	const ownRecipients = db
		.select({ email: tables.emailMessage.toAddress })
		.from(tables.emailMessage)
		.where(
			and(
				eq(tables.emailMessage.organizationId, organizationId),
				inArray(tables.emailMessage.status, [
					EmailMessageStatus.BOUNCED,
					EmailMessageStatus.COMPLAINED,
				]),
			),
		);
	const visible = or(
		eq(tables.emailSuppression.organizationId, organizationId),
		and(
			isNull(tables.emailSuppression.organizationId),
			inArray(tables.emailSuppression.email, ownRecipients),
		),
	);
	const [rows, [count]] = await Promise.all([
		db
			.select({
				email: tables.emailSuppression.email,
				reason: tables.emailSuppression.reason,
				detail: tables.emailSuppression.detail,
				createdAt: tables.emailSuppression.createdAt,
			})
			.from(tables.emailSuppression)
			.where(visible)
			.orderBy(desc(tables.emailSuppression.createdAt))
			.limit(limit),
		db
			.select({ total: sql<number>`count(*)::int` })
			.from(tables.emailSuppression)
			.where(visible),
	]);
	return { total: count?.total ?? 0, addresses: rows };
}
