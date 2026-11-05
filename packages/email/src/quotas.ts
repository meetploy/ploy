import { createHash } from "node:crypto";

import { consumeRateLimit } from "@meetploy/cache";

import type { RateLimitResult } from "@meetploy/cache";

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_SECONDS = 60 * 60;
/** Emails one organization may send to one address per hour. */
export const PER_RECIPIENT_HOURLY_LIMIT = 10;

/** Quotas fail closed: mail is never sent without a successful reservation. */
async function consume(
	key: string,
	limit: number,
	windowSeconds: number,
	amount = 1,
): Promise<boolean> {
	return (await consumeRateLimit(key, limit, windowSeconds, amount)).allowed;
}

function utcDay(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

/**
 * Daily budget per project and purpose, so auth mail never competes with
 * worker mail. One email to several recipients consumes one unit each.
 */
export async function consumeDailyQuota(
	scope: string,
	purpose: string,
	limit: number,
	recipients = 1,
): Promise<boolean> {
	return (await reserveDailyQuota(scope, purpose, limit, recipients)).allowed;
}

/** Emails the inboxes of one organization may receive per UTC day. */
export const INBOX_DAILY_LIMIT = 1000;

export function consumeInboxQuota(organizationId: string): Promise<boolean> {
	return consumeDailyQuota(organizationId, "inbox", INBOX_DAILY_LIMIT);
}

export function consumeRecipientQuota(
	organizationId: string,
	recipient: string,
	purpose?: string,
): Promise<boolean> {
	const hash = createHash("sha256")
		.update(recipient.trim().toLowerCase())
		.digest("hex");
	return consume(
		`email:rcpt:${organizationId}:${hash}`,
		purpose === "auth" ? 3 : PER_RECIPIENT_HOURLY_LIMIT,
		HOUR_SECONDS,
	);
}
export function reserveDailyQuota(
	scope: string,
	purpose: string,
	limit: number,
	recipients = 1,
): Promise<RateLimitResult> {
	return consumeRateLimit(
		`email:quota:${scope}:${purpose}:${utcDay()}`,
		limit,
		DAY_SECONDS,
		recipients,
	);
}
