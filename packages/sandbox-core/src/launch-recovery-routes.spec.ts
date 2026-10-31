import { afterEach, expect, test, vi } from "vitest";

import { SandboxLaunchError } from "./launch-error.js";
import { createSandboxRoutes } from "./routes.js";

import type { SandboxManager } from "./manager.js";

const context = {
	sandboxId: "record",
	projectId: "project",
	containerId: "owned-provider-handle",
	provider: "fake",
	phase: "environment" as const,
};
afterEach(() => vi.unstubAllEnvs());

test("initialization errors correlate request and owned provider handle without printing private environment", async () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "synthetic-private-control-plane-token");
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const routes = createSandboxRoutes(
		{
			launch: async () => {
				throw new SandboxLaunchError(
					new Error("sensitive-provider-error-body"),
					context,
				);
			},
		} as unknown as SandboxManager,
		{ logger },
	);
	const response = await routes.request("/task/launch", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer synthetic-private-control-plane-token",
		},
		body: JSON.stringify({
			scope: {
				organizationId: "org",
				projectId: "project",
				externalId: "task",
				bindingName: "Sandbox",
			},
		}),
	});
	expect(response.status).toBe(500);
	const body = await response.json();
	expect(body.requestId).toEqual(expect.any(String));
	expect(logger.error).toHaveBeenCalledWith(
		"Sandbox launch failed",
		expect.objectContaining({ ...context, requestId: body.requestId }),
	);
	expect(JSON.stringify([body, logger.error.mock.calls])).not.toContain(
		"sensitive-provider-error-body",
	);
	expect(JSON.stringify([body, logger.error.mock.calls])).not.toContain(
		"synthetic-private-control-plane-token",
	);
});
