import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";

import { createSandboxToken } from "@meetploy/shared";

import { createSandboxRoutes } from "./routes.js";

import type { SandboxManager } from "./manager.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	deploymentId: "deployment",
	bindingName: "Sandbox",
	externalId: "task",
};
const view = {
	state: "stopped",
	knownStopped: true,
	reservation: "allocated",
	process: null,
	markerPresent: null,
};
beforeEach(() => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"inspection-fixture-signing-secret-at-least-32-chars",
	);
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
});
function routeFixture(allowed = true) {
	const inspect = vi.fn(async () => view);
	const authorizeScope = vi.fn(async () => allowed);
	const routes = createSandboxRoutes({ inspect } as unknown as SandboxManager, {
		authorizeScope,
	});
	return { routes, inspect, authorizeScope };
}
async function request(
	f: ReturnType<typeof routeFixture>,
	options: Record<string, unknown> = {},
	externalId = "task",
) {
	const token = await createSandboxToken("org", "project", "deployment");
	return await f.routes.request(`/${externalId}/inspect`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer " + token,
		},
		body: JSON.stringify({ scope, ...options }),
	});
}
function inspectionRouteCases() {
	test("normal signed customer scope can inspect after current server authorization", async () => {
		const f = routeFixture();
		const response = await request(f, {
			processId: "task-process",
			markerPath: "/sandbox/ready",
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(view);
		expect(f.authorizeScope).toHaveBeenCalledWith(scope);
		expect(f.inspect).toHaveBeenCalledExactlyOnceWith(scope, {
			processId: "task-process",
			markerPath: "/sandbox/ready",
		});
	});
	test("token scope and URL id override forged body scope, launch and command fields", async () => {
		const f = routeFixture();
		const response = await request(f, {
			scope: {
				organizationId: "foreign",
				projectId: "foreign",
				externalId: "foreign",
				bindingName: "Sandbox",
			},
			markerPath: "/sandbox/ready",
			command: "resume",
			launch: {
				envVars: { SECRET: "not-forwarded" },
				capabilityProfile: "task-supervisor",
			},
		});
		expect(response.status).toBe(200);
		expect(f.inspect).toHaveBeenCalledWith(scope, {
			processId: undefined,
			markerPath: "/sandbox/ready",
		});
	});
	test("current authorization denial rejects even a valid customer token", async () => {
		const f = routeFixture(false);
		const response = await request(f);
		expect(response.status).toBe(401);
		expect(f.inspect).not.toHaveBeenCalled();
	});
	test("missing authentication is denied before inspecting", async () => {
		const f = routeFixture();
		const response = await f.routes.request("/task/inspect", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(response.status).toBe(401);
		expect(f.inspect).not.toHaveBeenCalled();
	});
	test("normal customer tokens cannot inspect reserved build IDs", async () => {
		const f = routeFixture();
		const response = await request(f, {}, "ploy-build:private");
		expect(response.status).toBe(401);
		expect(f.inspect).not.toHaveBeenCalled();
	});
	test.each([
		{ markerPath: "relative" },
		{ markerPath: 123 },
		{ markerPath: "/bad\0path" },
		{ processId: "../../other" },
		{ processId: 123 },
	])(
		"rejects invalid read-only options before provider access: %j",
		async (options) => {
			const f = routeFixture();
			const response = await request(f, options);
			expect(response.status).toBe(400);
			expect(f.inspect).not.toHaveBeenCalled();
		},
	);
}
describe("private non-waking inspection route", inspectionRouteCases);
