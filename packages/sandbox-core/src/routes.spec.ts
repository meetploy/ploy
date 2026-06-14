import { Hono } from "hono";
import { describe, expect, test } from "vitest";

import { createSandboxRoutes } from "./routes.js";

import type { SandboxManager } from "./manager.js";

// A stub manager is enough: these cases return on validation before any method
// is called, so they guard the routing contract (path shape) the SDK depends on.
const stubManager = {} as SandboxManager;

const app = new Hono();
app.route("/v1/sandboxes", createSandboxRoutes(stubManager));

const scope = {
	organizationId: "org",
	projectId: "proj",
	bindingName: "Sandbox",
	externalId: "demo",
};

describe("sandbox HTTP routing", () => {
	test("routes /v1/sandboxes/:externalId/launch (400 on missing scope, not 404)", async () => {
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(400);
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
});
