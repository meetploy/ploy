import { createHash } from "node:crypto";

import { clientIpRateLimitKey } from "@meetploy/shared";

import type { RateLimiter } from "./types.js";

export interface RateLimitRule {
	limit: number;
	windowSeconds: number;
}

/**
 * Default limits, applied to every project. Credential endpoints follow the
 * common 30 requests / 5 minutes / IP baseline; per-account sign-in attempts
 * are capped separately so a distributed attack on one account is slowed down
 * too.
 */
export const AUTH_RATE_LIMITS = {
	/**
	 * Sign-up, password sign-in and change, passkey verification, sign-in link
	 * use, OAuth callbacks.
	 */
	credentialPerIp: { limit: 30, windowSeconds: 5 * 60 },
	/** OAuth starts and passkey option requests. */
	challengePerIp: { limit: 60, windowSeconds: 5 * 60 },
	/** Password sign-in attempts against one email address. */
	signinPerEmail: { limit: 10, windowSeconds: 15 * 60 },
	/** Native ID-token sign-ins of one provider account. */
	idTokenPerSubject: { limit: 10, windowSeconds: 5 * 60 },
	/** Signed provider notifications, e.g. from Apple's delivery servers. */
	notificationPerIp: { limit: 1000, windowSeconds: 5 * 60 },
	/** Verified provider notifications about one provider account. */
	notificationPerSubject: { limit: 10, windowSeconds: 5 * 60 },
	/** Refresh token exchanges and revocations from one IP. */
	tokenPerIp: { limit: 120, windowSeconds: 5 * 60 },
	/** Session reads and sign-outs. */
	sessionPerIp: { limit: 600, windowSeconds: 60 },
	/**
	 * Session reads by the app's server code, counted per session. An open page
	 * that streams can need about one a second, so this leaves room for a
	 * hundred such pages in one session.
	 */
	checkPerSession: { limit: 6000, windowSeconds: 60 },
	/**
	 * Sign-outs by the app's server code, counted per session and apart from
	 * its checks, so a session over its limit of checks can still sign out.
	 */
	signOutPerSession: { limit: 600, windowSeconds: 60 },
	/** Verification, password reset and sign-in link emails requested from one IP. */
	emailPerIp: { limit: 10, windowSeconds: 60 * 60 },
	/** Short burst shared by every auth email endpoint, including sign-up. */
	emailBurstPerIp: { limit: 3, windowSeconds: 15 * 60 },
	/** Verification, password reset and sign-in link emails sent to one address. */
	emailPerAddress: { limit: 3, windowSeconds: 60 * 60 },
} satisfies Record<string, RateLimitRule>;

export type AuthRateLimitName = keyof typeof AUTH_RATE_LIMITS;

/** Fixed-window, in-process limiter for local development and tests. */
export function createMemoryRateLimiter(): RateLimiter {
	const windows = new Map<string, { count: number; resetAt: number }>();
	return {
		hit(key, limit, windowSeconds) {
			const now = Date.now();
			let entry = windows.get(key);
			if (!entry || entry.resetAt <= now) {
				entry = { count: 0, resetAt: now + windowSeconds * 1000 };
				windows.set(key, entry);
			}
			entry.count += 1;
			if (windows.size > 10_000) {
				for (const [k, v] of windows) {
					if (v.resetAt <= now) {
						windows.delete(k);
					}
				}
			}
			return Promise.resolve({
				allowed: entry.count <= limit,
				retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
			});
		},
	};
}

/** Shared admission for hosted auth, bindings and the platform dashboard. */
export async function checkAuthEmailRateLimit(
	limiter: RateLimiter,
	scope: string,
	clientIp: string | null,
	email: string,
): Promise<{ allowed: boolean; retryAfter: number }> {
	const address = createHash("sha256")
		.update(email.trim().toLowerCase())
		.digest("hex");
	// IPv6 clients share their /64's bucket; see clientIpRateLimitKey.
	const ip = clientIpRateLimitKey(clientIp) ?? "unknown";
	const subjects = [
		["emailBurstPerIp", ip],
		["emailPerIp", ip],
		["emailPerAddress", address],
	] as const;
	for (const [name, subject] of subjects) {
		const rule = AUTH_RATE_LIMITS[name];
		const result = await limiter.hit(
			`ploy-auth:${scope}:${name}:${subject}`,
			rule.limit,
			rule.windowSeconds,
		);
		if (!result.allowed) {
			return result;
		}
	}
	return { allowed: true, retryAfter: 0 };
}
