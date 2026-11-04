import { logger } from "@meetploy/logger";

import { redisClient } from "./redis.js";

export interface RateLimitResult {
	allowed: boolean;
	retryAfter: number;
	/** The counter could not be read; this is not confirmed exhaustion. */
	unavailable?: boolean;
}
/** Atomically charges a fixed window. Unavailable counters deny by default. */
export async function consumeRateLimit(
	key: string,
	limit: number,
	windowSeconds: number,
	amount = 1,
	failOpen = false,
): Promise<RateLimitResult> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const results = await Promise.race([
			redisClient
				.multi()
				.set(key, 0, "EX", windowSeconds, "NX")
				.incrby(key, amount)
				.ttl(key)
				.exec(),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), 500);
			}),
		]);
		if (
			!results ||
			results.length !== 3 ||
			results.some(([error]) => error !== null)
		) {
			throw new Error("Rate limit transaction failed");
		}
		const count = results[1][1];
		const ttl = results[2][1];
		if (
			typeof count !== "number" ||
			typeof ttl !== "number" ||
			!Number.isSafeInteger(count) ||
			count < amount ||
			!Number.isSafeInteger(ttl) ||
			ttl < 0
		) {
			throw new Error("Invalid rate limit counter");
		}
		return { allowed: count <= limit, retryAfter: Math.max(1, ttl) };
	} catch {
		logger.warn("Rate limit counter unavailable", { failOpen });
		return {
			allowed: failOpen,
			retryAfter: failOpen ? 0 : windowSeconds,
			unavailable: true,
		};
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}
