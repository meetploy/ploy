import { afterEach, describe, expect, test, vi } from "vitest";

import { ProcessStartError } from "./process-start.js";
import { createSandboxRoutes } from "./routes.js";

import type { SandboxManager } from "./manager.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "Sandbox",
	externalId: "task",
};
afterEach(() => vi.unstubAllEnvs());

function routesWith(startProcess: ReturnType<typeof vi.fn>) {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "local-test-only-auth");
	return createSandboxRoutes({ startProcess } as unknown as SandboxManager);
}

async function start(routes: ReturnType<typeof createSandboxRoutes>) {
	return await routes.request("/task/processes/start", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer local-test-only-auth",
		},
		body: JSON.stringify({
			scope,
			command: "supervisor",
			options: {
				processId: "task-launch-1",
				cwd: "/sandbox",
				env: { TASK: "one" },
			},
		}),
	});
}

describe("idempotent process HTTP contract", () => {
	test("preserves caller process id and launch options", async () => {
		const manager = vi.fn().mockResolvedValue({
			id: "task-launch-1",
			status: "unknown",
			pid: null,
			command: "supervisor",
			exitCode: null,
			startedAt: "2026-01-01T00:00:00.000Z",
		});
		const response = await start(routesWith(manager));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			id: "task-launch-1",
			status: "unknown",
		});
		expect(manager).toHaveBeenCalledWith(
			scope,
			"supervisor",
			{ processId: "task-launch-1", cwd: "/sandbox", env: { TASK: "one" } },
			undefined,
			undefined,
		);
	});
	test.each([
		["invalid_process_id", 400],
		["process_conflict", 409],
		["process_uncertain", 503],
	] as const)(
		"returns actionable %s without production internal error details",
		async (code, status) => {
			const response = await start(
				routesWith(
					vi
						.fn()
						.mockRejectedValue(
							new ProcessStartError(code, "Safe reconciliation instruction"),
						),
				),
			);
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual({
				code,
				error: "Safe reconciliation instruction",
			});
		},
	);
});
