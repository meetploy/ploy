import { Hono } from "hono";
import { afterEach, describe, expect, test } from "vitest";

import { createSandboxToken } from "@meetploy/shared";

import { createSandboxRoutes } from "./routes.js";

import type { SandboxManager } from "./manager.js";

// A stub manager is enough: these cases return on validation before any method
// is called, so they guard the routing contract (path shape) the SDK depends on.
const stubManager = {
	launch: (scope: { externalId: string }) =>
		Promise.resolve({
			id: "x",
			externalId: scope.externalId,
			status: "running",
		}),
	activeIds: (ids: string[]) => ids,
} as unknown as SandboxManager;

const app = new Hono();
app.route("/v1/sandboxes", createSandboxRoutes(stubManager));

const scope = {
	organizationId: "org",
	projectId: "proj",
	bindingName: "Sandbox",
	externalId: "demo",
};

afterEach(() => {
	delete process.env.NODE_ENV;
	delete process.env.PLOY_AI_TOKEN_SECRET;
	delete process.env.SANDBOX_AUTH_TOKEN;
});

describe("sandbox HTTP routing", () => {
	test("routes /v1/sandboxes/:externalId/launch (401 on missing scope, not 404)", async () => {
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(401);
	});

	test("routes the per-id exec path and validates the command", async () => {
		const res = await app.request("/v1/sandboxes/demo/exec", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(400);
	});

	test("routes nested file paths under :externalId", async () => {
		const res = await app.request("/v1/sandboxes/demo/files/write", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(400);
	});

	test("unknown action 404s", async () => {
		const res = await app.request("/v1/sandboxes/demo/bogus", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(404);
	});

	test("production rejects a forged body scope with no token", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = "test-secret";
		const res = await app.request("/v1/sandboxes/victim/launch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			// A valid-looking scope for someone else's project, but no signed token.
			body: JSON.stringify({
				scope: { ...scope, projectId: "victim-project", externalId: "victim" },
			}),
		});
		expect(res.status).toBe(401);
		await expect(res.json()).resolves.toMatchObject({
			error: "Unauthorized sandbox request",
			reason:
				"no-bearer-token (header absent or stripped before the control plane)",
		});
	});

	test("production accepts a valid signed token and derives its scope", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = "test-secret";
		const token = await createSandboxToken("org", "proj", "dep");
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(200);
	});

	test("production accepts the static auth token and trusts the body scope", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(200);
	});

	test("production rejects a wrong static auth token", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = "test-secret";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer wrong-secret",
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(401);
		await expect(res.json()).resolves.toMatchObject({
			error: "Unauthorized sandbox request",
			reason: "static-token-mismatch (Bearer != SANDBOX_AUTH_TOKEN)",
		});
	});

	test("/active requires auth in production", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const unauth = await app.request("/v1/sandboxes/active", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ids: ["x"] }),
		});
		expect(unauth.status).toBe(401);

		const ok = await app.request("/v1/sandboxes/active", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({ ids: ["x"] }),
		});
		expect(ok.status).toBe(200);
	});
});
