import { Hono } from "hono";
import { describe, expect, test, vi, beforeEach } from "vitest";

import { consumeRateLimit } from "@meetploy/cache";

import { apiAuth } from "./config.js";
import { authHandler } from "./handler.js";

vi.mock("@meetploy/cache", () => ({ consumeRateLimit: vi.fn() }));
beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(consumeRateLimit).mockResolvedValue({
		allowed: true,
		retryAfter: 0,
	});
});

vi.mock("./config.js", () => ({
	apiAuth: {
		handler: vi.fn(() => new Response("auth")),
	},
}));

describe("auth handler routing", () => {
	test("does not intercept protected API routes", async () => {
		const app = new Hono();
		let protectedMiddlewareCalls = 0;
		const protectedRoutes = new Hono();
		protectedRoutes.use("/*", async (_c, next) => {
			protectedMiddlewareCalls++;
			await next();
		});
		protectedRoutes.get("/orgs", (c) => c.json({ ok: true }));

		app.route("/", authHandler);
		app.route("/", protectedRoutes);

		const response = await app.request("http://localhost/orgs");

		expect(response.status).toBe(200);
		expect(protectedMiddlewareCalls).toBe(1);
	});
});
describe("platform auth email admission", () => {
	test.each([
		"sign-up/email",
		"request-password-reset",
		"forget-password",
		"send-verification-email",
	])("protects %s before Better Auth runs", async (path) => {
		vi.mocked(consumeRateLimit).mockResolvedValue({
			allowed: false,
			retryAfter: 900,
		});
		const response = await authHandler.request(`/auth/${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "victim@example.com" }),
		});
		expect(response.status).toBe(429);
		expect(response.headers.get("Retry-After")).toBe("900");
		expect(apiAuth.handler).not.toHaveBeenCalled();
	});
	test("leaves non-email sign-in available", async () => {
		vi.mocked(consumeRateLimit).mockResolvedValue({
			allowed: false,
			retryAfter: 900,
		});
		expect(
			(await authHandler.request("/auth/sign-in/email", { method: "POST" }))
				.status,
		).toBe(200);
		expect(consumeRateLimit).not.toHaveBeenCalled();
	});
	test("normalizes recipient identity across requests", async () => {
		for (const email of [" User@Example.com ", "user@example.com"]) {
			expect(
				(
					await authHandler.request("/auth/send-verification-email", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ email }),
					})
				).status,
			).toBe(200);
		}
		const addressKeys = vi
			.mocked(consumeRateLimit)
			.mock.calls.filter(([key]) => key.includes(":emailPerAddress:"));
		expect(addressKeys).toHaveLength(2);
		expect(addressKeys[0][0]).toBe(addressKeys[1][0]);
		expect(addressKeys[0][0]).not.toContain("user@example.com");
	});
});
