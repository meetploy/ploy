import { createHash } from "node:crypto";

import { redisClient } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_SECONDS = 60 * 60;
/** Emails one organization may send to one address per hour. */
export const PER_RECIPIENT_HOURLY_LIMIT = 10;

/**
 * Increments a fixed-window counter and reports whether it is still within
 * `limit`. Fails open: a Redis outage must not stop password resets.
 */
async function consume(
	key: string,
	limit: number,
	windowSeconds: number,
	amount = 1,
): Promise<boolean> {
	try {
		const results = await redisClient
			.multi()
			.set(key, 0, "EX", windowSeconds, "NX")
			.incrby(key, amount)
			.exec();
		const count = Number(results?.[1]?.[1] ?? 0);
		return count <= limit;
	} catch (error) {
		logger.warn("Email quota counter unavailable, allowing send", {
			err: error instanceof Error ? error : new Error(String(error)),
		});
		return true;
	}
}

function utcDay(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

/**
 * Daily budget per project and purpose, so auth mail never competes with
 * worker mail. One email to several recipients consumes one unit each.
 */
export function consumeDailyQuota(
	scope: string,
	purpose: string,
	limit: number,
	recipients = 1,
): Promise<boolean> {
	return consume(
		`email:quota:${scope}:${purpose}:${utcDay()}`,
		limit,
		DAY_SECONDS,
		recipients,
	);
}

/** Emails the inboxes of one organization may receive per UTC day. */
export const INBOX_DAILY_LIMIT = 1000;

export function consumeInboxQuota(organizationId: string): Promise<boolean> {
	return consumeDailyQuota(organizationId, "inbox", INBOX_DAILY_LIMIT);
}

export function consumeRecipientQuota(
	organizationId: string,
	recipient: string,
): Promise<boolean> {
	const hash = createHash("sha256").update(recipient).digest("hex");
	return consume(
		`email:rcpt:${organizationId}:${hash}`,
		PER_RECIPIENT_HOURLY_LIMIT,
		HOUR_SECONDS,
	);
}
