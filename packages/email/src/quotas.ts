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
): Promise<boolean> {
	try {
		const results = await redisClient
			.multi()
			.set(key, 0, "EX", windowSeconds, "NX")
			.incr(key)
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

/** Daily budget per project and purpose, so auth mail never competes with worker mail. */
export function consumeDailyQuota(
	scope: string,
	purpose: string,
	limit: number,
): Promise<boolean> {
	return consume(
		`email:quota:${scope}:${purpose}:${utcDay()}`,
		limit,
		DAY_SECONDS,
	);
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
