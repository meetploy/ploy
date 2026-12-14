import { describe, expect, test, vi } from "vitest";

import {
	isTurnstileEnabledFor,
	turnstileChallenge,
	verifyTurnstileToken,
} from "./turnstile.js";

const keys = {
	AUTH_TURNSTILE_SITE_KEY: "site",
	AUTH_TURNSTILE_SECRET_KEY: "secret",
};

function answering(status: number, body: unknown) {
	return vi.fn(() =>
		Promise.resolve(new Response(JSON.stringify(body), { status })),
	) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("isTurnstileEnabledFor", () => {
	test("is off without configuration", () => {
		expect(isTurnstileEnabledFor("p1", {})).toBe(false);
		expect(
			isTurnstileEnabledFor("p1", { AUTH_TURNSTILE_PROJECT_IDS: "p1" }),
		).toBe(false);
	});

	test("is on only for listed projects", () => {
		const env = { ...keys, AUTH_TURNSTILE_PROJECT_IDS: " p1 , p2 " };
		expect(isTurnstileEnabledFor("p1", env)).toBe(true);
		expect(isTurnstileEnabledFor("p2", env)).toBe(true);
		expect(isTurnstileEnabledFor("p3", env)).toBe(false);
		expect(isTurnstileEnabledFor("p3", { ...keys })).toBe(false);
	});

	test("a star turns it on for every project", () => {
		expect(
			isTurnstileEnabledFor("any", {
				...keys,
				AUTH_TURNSTILE_PROJECT_IDS: "*",
			}),
		).toBe(true);
	});

	test("needs both keys", () => {
		expect(
			isTurnstileEnabledFor("p1", {
				AUTH_TURNSTILE_SITE_KEY: "site",
				AUTH_TURNSTILE_PROJECT_IDS: "p1",
			}),
		).toBe(false);
	});

	test("the challenge carries the site key", () => {
		expect(
			turnstileChallenge("p1", { ...keys, AUTH_TURNSTILE_PROJECT_IDS: "p1" })
				?.siteKey,
		).toBe("site");
		expect(turnstileChallenge("p1", keys)).toBeNull();
	});
});

describe("verifyTurnstileToken", () => {
	test("passes a token Cloudflare accepts", async () => {
		const fetcher = answering(200, { success: true });
		await expect(
			verifyTurnstileToken("secret", "token", "1.2.3.4", fetcher),
		).resolves.toBe(true);
		const [, init] = fetcher.mock.calls[0] as [string, RequestInit];
		const form = init.body as URLSearchParams;
		expect(form.get("secret")).toBe("secret");
		expect(form.get("response")).toBe("token");
		expect(form.get("remoteip")).toBe("1.2.3.4");
	});

	test("fails a token Cloudflare rejects", async () => {
		await expect(
			verifyTurnstileToken(
				"secret",
				"token",
				null,
				answering(200, {
					success: false,
					"error-codes": ["invalid-input-response"],
				}),
			),
		).resolves.toBe(false);
		await expect(
			verifyTurnstileToken(
				"secret",
				"token",
				null,
				answering(200, {
					success: false,
					"error-codes": ["timeout-or-duplicate"],
				}),
			),
		).resolves.toBe(false);
	});

	test("passes while Cloudflare is unavailable or Ploy is misconfigured", async () => {
		await expect(
			verifyTurnstileToken("s", "t", null, answering(503, {})),
		).resolves.toBe(true);
		await expect(
			verifyTurnstileToken(
				"s",
				"t",
				null,
				vi.fn(() =>
					Promise.reject(new Error("offline")),
				) as unknown as typeof fetch,
			),
		).resolves.toBe(true);
		await expect(
			verifyTurnstileToken(
				"s",
				"t",
				null,
				answering(200, {
					success: false,
					"error-codes": ["invalid-input-secret"],
				}),
			),
		).resolves.toBe(true);
	});
});
