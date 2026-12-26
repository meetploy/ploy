import { blockLift, bounceCount, liftedBounces } from "@/block-lift.js";
import {
	notifyEmailAccessSuspended,
	notifyEmailBounceWarning,
} from "@/suspension-notifications.js";

import {
	and,
	db,
	desc,
	EmailAccessStatus,
	EmailMessageStatus,
	EmailSuppressionReason,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	or,
	sql,
	tables,
} from "@meetploy/db";
import { latestTimeSql } from "@meetploy/db/anonymous-rows";
import { logger } from "@meetploy/logger";

import type { BlockLift } from "@/block-lift.js";

/** Rates above these pause an organization until someone reviews it. */
export const MAX_BOUNCE_RATE = 0.05;
export const MAX_COMPLAINT_RATE = 0.0005;
/**
 * Bounce rates that email the organization's owners and Ploy's admins a
 * warning before sending is paused, lowest first. Each is sent once per
 * approval, and again only after the rate dropped back below the lowest.
 */
export const BOUNCE_WARNING_RATES = [0.01, 0.02] as const;
/**
 * Too few sends make a rate meaningless: one bounce among twenty emails is 5%.
 * Below this the bounce rate is measured over the longer window instead, and
 * when even that has too few sends, it is not judged at all.
 */
export const MIN_SENDS_FOR_BOUNCE_RATE = 50;
const MIN_COMPLAINTS = 2;
export const RATE_WINDOW_DAYS = 7;
/** Window used when the regular one has too few sends to judge. */
export const LONG_RATE_WINDOW_DAYS = 30;
/**
 * After a person approves or resumes sending, the automatic warnings and
 * pause wait this long, so a reviewed organization is not paused again the
 * moment a few more bounces arrive. Rates are still measured from the
 * approval, so bounces during the cooldown count once it ends.
 */
export const MANUAL_APPROVAL_COOLDOWN_DAYS = 7;

export interface EmailReputation {
	/**
	 * Start of the measured window: a week ago (a month ago when the week has
	 * too few sends), or the last approval if later.
	 */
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
	const daysAgo = (days: number) =>
		new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	const approvedAt =
		access?.status === EmailAccessStatus.APPROVED &&
		access.reviewedByUserId &&
		access.reviewedAt
			? access.reviewedAt
			: null;
	const startOf = (days: number) => {
		const start = daysAgo(days);
		return approvedAt && approvedAt > start ? approvedAt : start;
	};
	const shortSince = startOf(RATE_WINDOW_DAYS);
	const longSince = startOf(LONG_RATE_WINDOW_DAYS);
	const recent = sql`${tables.emailMessage.createdAt} >= ${shortSince}`;
	const bouncedStatus = sql`${tables.emailMessage.status} = ${EmailMessageStatus.BOUNCED}`;
	const complainedStatus = sql`${tables.emailMessage.status} = ${EmailMessageStatus.COMPLAINED}`;

	const [counts] = await db
		.select({
			sent: sql<number>`count(*)::int`,
			bounced: sql<number>`count(*) filter (where ${bouncedStatus})::int`,
			complained: sql<number>`count(*) filter (where ${complainedStatus})::int`,
			recentSent: sql<number>`count(*) filter (where ${recent})::int`,
			recentBounced: sql<number>`count(*) filter (where ${recent} and ${bouncedStatus})::int`,
			recentComplained: sql<number>`count(*) filter (where ${recent} and ${complainedStatus})::int`,
		})
		.from(tables.emailMessage)
		.where(
			and(
				eq(tables.emailMessage.organizationId, organizationId),
				gte(tables.emailMessage.createdAt, longSince),
			),
		);
	// A quiet week is judged on the month instead, so a handful of emails
	// with one bounce among them cannot pause (or warn) on its own.
	const useLong = (counts?.recentSent ?? 0) < MIN_SENDS_FOR_BOUNCE_RATE;
	const since = useLong ? longSince : shortSince;
	const windowDays = useLong ? LONG_RATE_WINDOW_DAYS : RATE_WINDOW_DAYS;
	const stats = useLong
		? counts
		: {
				sent: counts?.recentSent,
				bounced: counts?.recentBounced,
				complained: counts?.recentComplained,
			};
	const sent = stats?.sent ?? 0;
	const bounced = stats?.bounced ?? 0;
	const complained = stats?.complained ?? 0;
	return {
		since,
		windowDays,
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

/** Whether the bounce rate has enough sends behind it to act on. */
function bounceRateMeasured(reputation: EmailReputation): boolean {
	return reputation.sent >= MIN_SENDS_FOR_BOUNCE_RATE;
}

/** Why the reputation warrants a pause, or null when it does not. */
export function reputationPauseReason(
	reputation: EmailReputation,
): string | null {
	const { sent, bounced, complained } = reputation;
	if (sent === 0) {
		return null;
	}
	if (bounceRateMeasured(reputation) && bounced / sent > MAX_BOUNCE_RATE) {
		return `bounce rate ${((bounced / sent) * 100).toFixed(1)}%`;
	}
	if (complained >= MIN_COMPLAINTS && complained / sent > MAX_COMPLAINT_RATE) {
		return `complaint rate ${((complained / sent) * 100).toFixed(2)}%`;
	}
	return null;
}

/**
 * The highest bounce warning level (a rate from BOUNCE_WARNING_RATES) the
 * reputation reached, 0 when it is measured and below every level, or null
 * when there are too few sends to tell.
 */
export function bounceWarningRate(reputation: EmailReputation): number | null {
	if (!bounceRateMeasured(reputation) || reputation.bounceRate === null) {
		return null;
	}
	const rate = reputation.bounceRate;
	return BOUNCE_WARNING_RATES.filter((level) => rate > level).at(-1) ?? 0;
}

/** Whole percent stored for a warning level, so 0.02 compares exactly. */
function warningPercent(rate: number): number {
	return Math.round(rate * 100);
}

/**
 * Pauses an organization whose bounce or complaint rate puts the shared SES
 * account at risk, and tells its owners and Ploy's admins. An admin resumes it
 * after review. Before that, a rising bounce rate sends each warning level
 * once, so the owners can fix the cause while email still goes out.
 */
export async function enforceReputation(organizationId: string): Promise<void> {
	if (await inManualApprovalCooldown(organizationId)) {
		return;
	}
	const reputation = await getEmailReputation(organizationId);
	const reason = reputationPauseReason(reputation);
	if (!reason) {
		await warnAboutBounceRate(organizationId, reputation);
		return;
	}

	const paused = await db
		.update(tables.emailAccess)
		.set({
			status: EmailAccessStatus.SUSPENDED,
			reviewNote: `Paused automatically: ${reason} over the last ${reputation.windowDays} days. Contact support to resume sending.`,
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

/** Whether a person approved sending less than the cooldown ago. */
async function inManualApprovalCooldown(
	organizationId: string,
): Promise<boolean> {
	const access = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: organizationId } },
		columns: { status: true, reviewedAt: true, reviewedByUserId: true },
	});
	if (
		access?.status !== EmailAccessStatus.APPROVED ||
		!access.reviewedByUserId ||
		!access.reviewedAt
	) {
		return false;
	}
	const cooldownMs = MANUAL_APPROVAL_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
	return Date.now() - access.reviewedAt.getTime() < cooldownMs;
}

async function warnAboutBounceRate(
	organizationId: string,
	reputation: EmailReputation,
): Promise<void> {
	const level = bounceWarningRate(reputation);
	if (level === null) {
		return;
	}
	const organization = eq(tables.emailAccess.organizationId, organizationId);
	if (level === 0) {
		// Back below every level: the next rise warns again.
		await db
			.update(tables.emailAccess)
			.set({ bounceWarningPercent: null })
			.where(
				and(organization, isNotNull(tables.emailAccess.bounceWarningPercent)),
			);
		return;
	}

	const percent = warningPercent(level);
	const warned = await db
		.update(tables.emailAccess)
		.set({ bounceWarningPercent: percent })
		.where(
			and(
				organization,
				eq(tables.emailAccess.status, EmailAccessStatus.APPROVED),
				or(
					isNull(tables.emailAccess.bounceWarningPercent),
					lt(tables.emailAccess.bounceWarningPercent, percent),
				),
			),
		)
		.returning({ id: tables.emailAccess.id });
	if (warned.length === 0) {
		return;
	}
	logger.warn("Warned organization about its email bounce rate", {
		organizationId,
		level: percent,
		sent: reputation.sent,
		bounced: reputation.bounced,
	});
	// Only the request that raised the level notifies, so each level alerts once.
	await notifyEmailBounceWarning(organizationId, level, reputation);
}

export interface BlockedAddress {
	/** The `email_suppression` row. */
	id: string;
	email: string;
	reason: EmailSuppressionReason;
	detail: string | null;
	createdAt: Date;
	/** Permanent bounces so far, across organizations; 0 for other reasons. */
	bounces: number;
	/** Project of the organization's latest email that bounced on the address. */
	projectId: string | null;
	/** Whether and from when the organization can lift the block itself. */
	lift: BlockLift;
}

/**
 * Addresses Ploy refuses to send this organization's email to: its own
 * complaints and manual blocks, plus permanent bounces of mail it sent.
 * Bounces are blocked platform-wide, but an organization only sees the ones
 * its own email caused since the address was last lifted, so a block another
 * sender caused afterwards stays invisible.
 *
 * With `projectId`, only addresses that project's email bounced on or was
 * reported by. With `email`, only that address.
 */
export async function listBlockedAddresses(
	organizationId: string,
	{
		limit = 100,
		offset = 0,
		projectId,
		email,
		database = db,
	}: {
		limit?: number;
		offset?: number;
		projectId?: string;
		email?: string;
		database?: Pick<typeof db, "select">;
	} = {},
): Promise<{ total: number; addresses: BlockedAddress[] }> {
	const suppression = tables.emailSuppression;
	const message = tables.emailMessage;
	const bouncedMessage = sql`${message.status} = ${EmailMessageStatus.BOUNCED}`;
	// Of an email stored under its full hour, a lift in that hour hides nothing:
	// the organization could otherwise not see or lift the block that follows.
	const sentAt = latestTimeSql(message.createdAt);
	const own = database
		.select({
			email: message.toAddress,
			lastAt: (projectId
				? sql`max(${sentAt}) filter (where ${message.projectId} = ${projectId})`
				: sql`max(${sentAt})`
			).as("last_at"),
			bouncedAt: sql`max(${sentAt}) filter (where ${bouncedMessage})`.as(
				"bounced_at",
			),
			projectId: sql<
				string | null
			>`(array_agg(${message.projectId} order by ${sentAt} desc) filter (where ${bouncedMessage}))[1]`.as(
				"last_project_id",
			),
		})
		.from(message)
		.where(
			and(
				eq(message.organizationId, organizationId),
				inArray(message.status, [
					EmailMessageStatus.BOUNCED,
					EmailMessageStatus.COMPLAINED,
				]),
				email ? eq(message.toAddress, email) : undefined,
			),
		)
		.groupBy(message.toAddress)
		.as("own");
	const lifted = liftedBounces(suppression.email);
	// The organization's own complaint or manual block of the same address:
	// lifting the bounce alone would not make the address reachable for it.
	const held = sql<boolean>`exists (select 1 from ${suppression} "held" where "held"."email" = ${suppression.email} and "held"."organization_id" = ${organizationId} and "held"."reason" <> ${EmailSuppressionReason.BOUNCE})`;
	const since = sql`coalesce(${lifted.liftedAt}, '-infinity'::timestamp)`;
	const visible = and(
		email ? eq(suppression.email, email) : undefined,
		or(
			and(
				eq(suppression.organizationId, organizationId),
				projectId ? sql`${own.lastAt} is not null` : undefined,
			),
			and(isNull(suppression.organizationId), sql`${own.lastAt} > ${since}`),
		),
	);
	const [rows, [count]] = await Promise.all([
		database
			.select({
				id: suppression.id,
				email: suppression.email,
				reason: suppression.reason,
				detail: suppression.detail,
				createdAt: suppression.createdAt,
				providerRefused: suppression.providerRefused,
				priorBounces: lifted.bounces,
				projectId: own.projectId,
				ownBounce: sql<boolean>`coalesce(${own.bouncedAt} > ${since}, false)`,
				held,
			})
			.from(suppression)
			.leftJoin(own, eq(own.email, suppression.email))
			.where(visible)
			.orderBy(desc(suppression.createdAt), desc(suppression.id))
			.limit(limit)
			.offset(offset),
		database
			.select({ total: sql<number>`count(*)::int` })
			.from(suppression)
			.leftJoin(own, eq(own.email, suppression.email))
			.where(visible),
	]);
	return {
		total: count?.total ?? 0,
		addresses: rows.map((row) => {
			const bounces = bounceCount(row);
			return {
				id: row.id,
				email: row.email,
				reason: row.reason,
				detail: row.detail,
				createdAt: row.createdAt,
				bounces,
				projectId: row.projectId,
				lift:
					row.ownBounce && !row.held
						? blockLift({ ...row, bounces })
						: { status: "support", availableAt: null },
			};
		}),
	};
}
