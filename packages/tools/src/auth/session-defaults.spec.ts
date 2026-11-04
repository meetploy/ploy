import { describe, expect, it } from "vitest";

import { planSessionRefresh, sessionUpdateAge } from "./session.js";

import type { AuthSettings } from "./types.js";

function settings(
	sessionExpiry: number,
	sessionUpdateAge?: number,
): AuthSettings {
	return {
		sessionExpiry,
		sessionUpdateAge,
		sessionMaxLifetime: null,
		allowSignups: true,
		passwordEnabled: true,
		passkeyEnabled: false,
		magicLinkEnabled: false,
		emailCodeEnabled: false,
		providers: {},
		requireName: false,
		requireEmailVerification: false,
	};
}

describe("short session refresh defaults", () => {
	it.each([300, 86400])(
		"refreshes legacy %i-second sessions before expiry",
		(expiry) => {
			const configured = settings(expiry, 86400);
			expect(sessionUpdateAge(configured)).toBe(expiry / 2);
			const now = expiry * 500;
			expect(
				planSessionRefresh(
					configured,
					{
						expiresAt: expiry * 1000,
						createdAt: 0,
						tokenExpiresAt: 34_560_000_000,
					},
					now,
				),
			).toMatchObject({ refreshed: true, expiresAt: now + expiry * 1000 });
		},
	);
	it("chooses a usable default for a short lifetime with no interval configured", () => {
		expect(sessionUpdateAge(settings(300))).toBe(150);
		expect(sessionUpdateAge(settings(604800))).toBe(86400);
	});
	it("preserves fixed expiry and explicitly valid intervals", () => {
		expect(sessionUpdateAge(settings(300, 0))).toBe(0);
		expect(sessionUpdateAge(settings(300, 299))).toBe(299);
	});
});
