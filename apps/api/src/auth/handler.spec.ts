import { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";

import { authHandler } from "./handler.js";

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
