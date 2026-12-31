import { afterEach, expect, test, vi } from "vitest";

import {
	SandboxLaunchError,
	SandboxProjectPolicyError,
	SandboxProviderError,
	SandboxStartTimeoutError,
} from "./launch-error.js";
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

/** Launches through the routes with a manager that fails with `cause`. */
const failLaunch = (cause: unknown) =>
	rejectLaunch(new SandboxLaunchError(cause, context));

async function rejectLaunch(error: Error) {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "synthetic-private-control-plane-token");
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const routes = createSandboxRoutes(
		{
			launch: () => Promise.reject(error),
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
	return { response, body: await response.json(), logger };
}

// Regression: a failed launch was logged only as "Sandbox initialization
// incomplete", which hid that Boat had not answered in time.
test("logs why a launch failed and marks a start timeout for the caller", async () => {
	const { response, body, logger } = await failLaunch(
		new SandboxStartTimeoutError("boat resume failed: no answer within 120s"),
	);
	expect(response.status).toBe(500);
	expect(body).toEqual({
		error: "Sandbox launch failed",
		code: "start_timeout",
		requestId: expect.any(String),
	});
	expect(logger.error).toHaveBeenCalledWith(
		"Sandbox launch failed",
		expect.objectContaining({
			...context,
			requestId: body.requestId,
			cause: "boat resume failed: no answer within 120s",
		}),
	);
});

// Regression: a project's own policy was reported as a failure of the service.
test("answers a policy refusal with a 409 and its reason", async () => {
	const message =
		"Approved Docker image policy cannot run on this sandbox provider";
	const { response, body, logger } = await rejectLaunch(
		new SandboxProjectPolicyError(message),
	);
	expect(response.status).toBe(409);
	expect(body).toEqual({ error: message, code: "sandbox_project_policy" });
	expect(logger.error).not.toHaveBeenCalled();
	expect(logger.warn).toHaveBeenCalledWith(
		"Sandbox launch refused by project policy",
		{ reason: message },
	);
});

test("logs a provider's rejection without marking it as a timeout", async () => {
	const { body, logger } = await failLaunch(
		new SandboxProviderError("boat resume failed: HTTP 500 unknown_error"),
	);
	expect(body.code).toBe("sandbox_initialization_failed");
	expect(logger.error).toHaveBeenCalledWith(
		"Sandbox launch failed",
		expect.objectContaining({
			cause: "boat resume failed: HTTP 500 unknown_error",
		}),
	);
});

test("names only the type and system code of any other cause", async () => {
	const { body, logger } = await failLaunch(
		new TypeError("private text", {
			cause: Object.assign(new Error("private host"), { code: "ECONNRESET" }),
		}),
	);
	expect(logger.error).toHaveBeenCalledWith(
		"Sandbox launch failed",
		expect.objectContaining({ cause: "TypeError: Error ECONNRESET" }),
	);
	expect(JSON.stringify([body, logger.error.mock.calls])).not.toContain(
		"private ",
	);
});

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
