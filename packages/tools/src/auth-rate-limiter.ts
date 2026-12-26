import { consumeRateLimit } from "@meetploy/cache";

import { createMemoryRateLimiter } from "./auth/rate-limit.js";

import type { RateLimiter } from "./auth/types.js";

/** Email requests fail closed; ordinary sign-in remains available during outages. */
export const redisAuthRateLimiter: RateLimiter = {
	hit(key, limit, windowSeconds) {
		return consumeRateLimit(
			key,
			limit,
			windowSeconds,
			1,
			!key.includes(":email"),
		);
	},
};

/**
 * With request logs off, the limits of a project are counted in the memory of
 * this process: their keys hold the address of a caller. Each replica counts
 * for itself, and a restart starts over.
 */
const memoryAuthRateLimiter = createMemoryRateLimiter();

export function authRateLimiter(anonymous: boolean): RateLimiter {
	return anonymous ? memoryAuthRateLimiter : redisAuthRateLimiter;
}
