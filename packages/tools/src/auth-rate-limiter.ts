import { consumeRateLimit } from "@meetploy/cache";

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
