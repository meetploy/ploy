import { expect, it, vi } from "vitest";

import { PRIVATE_EXECUTION_SANDBOX_PREFIX } from "./execution-ledger.js";
import { createSandboxRoutes } from "./routes.js";

import type { SandboxManager } from "./manager.js";

async function privateScopeIsNeverGeneric(action: string) {
	const previousToken = process.env.SANDBOX_AUTH_TOKEN;
	const previousMode = process.env.NODE_ENV;
	process.env.SANDBOX_AUTH_TOKEN =
		"fixture-platform-transport-not-execution-authority";
	process.env.NODE_ENV = "production";
	try {
		const invoked = vi
			.fn()
			.mockResolvedValue({ id: "not-private-authority", status: "running" });
		const manager = new Proxy({}, { get: () => invoked }) as SandboxManager;
		const routes = createSandboxRoutes(manager);
		const externalId =
			PRIVATE_EXECUTION_SANDBOX_PREFIX + "private-physical-attempt";
		const response = await routes.request(
			`/${encodeURIComponent(externalId)}/${action}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${process.env.SANDBOX_AUTH_TOKEN}`,
				},
				body: JSON.stringify({
					scope: {
						organizationId: "org",
						projectId: "project",
						bindingName: "Sandbox",
						externalId,
					},
					command: "must-never-execute",
					path: "/",
					vars: {},
					processId: "fake",
				}),
			},
		);
		expect(response.status).toBe(401);
		expect(invoked).not.toHaveBeenCalled();
	} finally {
		if (previousToken === undefined) {
			delete process.env.SANDBOX_AUTH_TOKEN;
		} else {
			process.env.SANDBOX_AUTH_TOKEN = previousToken;
		}
		if (previousMode === undefined) {
			delete process.env.NODE_ENV;
		} else {
			process.env.NODE_ENV = previousMode;
		}
	}
}
it.each([
	"launch",
	"resume",
	"info",
	"exec",
	"inspect",
	"resource-record",
	"deletion-state",
	"files/read",
	"files/write",
	"env",
	"stop",
	"stop-run",
	"destroy",
])(
	"generic %s cannot operate on a private execution namespace even with platform transport auth",
	privateScopeIsNeverGeneric,
);
