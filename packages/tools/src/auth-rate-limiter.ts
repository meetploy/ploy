import { createHmac } from "node:crypto";

import { consumeRateLimit } from "@meetploy/cache";

import type { RateLimiter } from "./auth/types.js";

function authRateLimiter(storedKey: (key: string) => string): RateLimiter {
	return {
		/** Email requests fail closed; ordinary sign-in remains available during outages. */
		hit(key, limit, windowSeconds) {
			return consumeRateLimit(
				storedKey(key),
				limit,
				windowSeconds,
				1,
				!key.includes(":email"),
			);
		},
	};
}

export const redisAuthRateLimiter = authRateLimiter((key) => key);

/**
 * The same limits for a project with request logs off. Their keys hold the
 * address of a caller, so only a hash of them with the project's auth secret is
 * stored, which expires with the limit.
 */
export function hashedAuthRateLimiter(secret: string): RateLimiter {
	return authRateLimiter(
		(key) =>
			`ploy-auth:${createHmac("sha256", secret).update(key).digest("hex")}`,
	);
}
