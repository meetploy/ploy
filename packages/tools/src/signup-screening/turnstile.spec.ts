import { describe, expect, test, vi } from "vitest";

import {
	isTurnstileEnabledFor,
	turnstileChallenge,
	verifyTurnstileToken,
} from "./turnstile.js";

vi.mock("@meetploy/cache", () => ({
	redisClient: {
		get: () => Promise.resolve(null),
		set: () => Promise.resolve("OK"),
	},
}));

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
			turnstileChallenge("p1", "d1", {
				...keys,
				AUTH_TURNSTILE_PROJECT_IDS: "p1",
			})?.siteKey,
		).toBe("site");
		expect(turnstileChallenge("p1", "d1", keys)).toBeNull();
	});
});

describe("turnstileChallenge enforcement", () => {
	const env = { ...keys, AUTH_TURNSTILE_PROJECT_IDS: "p1" };

	function memoryStore() {
		const values = new Map<string, string>();
		return {
			get: (key: string) => Promise.resolve(values.get(key) ?? null),
			set: (key: string, value: string) => {
				values.set(key, value);
				return Promise.resolve("OK");
			},
		};
	}

	test("enforces only once the deployment sent a valid token", async () => {
		const store = memoryStore();
		const challenge = turnstileChallenge(
			"p1",
			"d1",
			env,
			store,
			answering(200, { success: true }),
		)!;
		await expect(challenge.enforced()).resolves.toBe(false);
		await expect(challenge.verify("token", null)).resolves.toBe(true);
		await expect(challenge.enforced()).resolves.toBe(true);

		// A newer or rolled-back deployment starts unenforced again.
		const other = turnstileChallenge("p1", "d2", env, store)!;
		await expect(other.enforced()).resolves.toBe(false);
	});

	test("a rejected or unchecked token does not enforce", async () => {
		const store = memoryStore();
		const rejected = turnstileChallenge(
			"p1",
			"d1",
			env,
			store,
			answering(200, {
				success: false,
				"error-codes": ["invalid-input-response"],
			}),
		)!;
		await expect(rejected.verify("token", null)).resolves.toBe(false);
		const offline = turnstileChallenge(
			"p1",
			"d1",
			env,
			store,
			answering(503, {}),
		)!;
		await expect(offline.verify("token", null)).resolves.toBe(true);
		await expect(offline.enforced()).resolves.toBe(false);
	});

	test("an unreachable store never enforces", async () => {
		const challenge = turnstileChallenge("p1", "d1", env, {
			get: () => Promise.reject(new Error("down")),
			set: () => Promise.reject(new Error("down")),
		})!;
		await expect(challenge.enforced()).resolves.toBe(false);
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
