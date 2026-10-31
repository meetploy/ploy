import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, test, vi } from "vitest";

import { SANDBOX_RUNTIME_CODE } from "./sandbox-runtime.js";

import type { SandboxClient } from "./sandbox-types.js";

interface Service {
	fetch: (url: string, init: RequestInit) => Promise<Response>;
}
const initialize = runInNewContext(
	`${SANDBOX_RUNTIME_CODE.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
	{ Response },
) as (
	binding: string,
	service: Service,
	url: string,
	scope: { organizationId: string; projectId: string },
) => { get: (id: string) => SandboxClient };
afterEach(() => vi.unstubAllGlobals());

function sdkTests() {
	test.each([false, true])(
		"preserves stable id and unknown state for session=%s",
		async (session) => {
			const fetch = vi.fn(async (url: string, _init: RequestInit) =>
				url.endsWith("/sessions")
					? Response.json({ sessionId: "session" })
					: Response.json({
							id: "launch-1",
							status: "unknown",
							pid: null,
							exitCode: null,
							command: "agent",
							startedAt: "2026-01-01T00:00:00.000Z",
						}),
			);
			const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
				organizationId: "org",
				projectId: "project",
			}).get("task");
			const target = session ? await client.createSession() : client;
			expect(
				await target.startProcess("agent", {
					processId: "launch-1",
					cwd: "/sandbox",
					env: { TASK: "one" },
				}),
			).toMatchObject({ id: "launch-1", status: "unknown" });
			const [url, init] = fetch.mock.calls.at(-1)!;
			expect(url).toBe(
				"https://sandbox.test/v1/sandboxes/task/processes/start",
			);
			expect(JSON.parse(String(init.body))).toEqual({
				scope: {
					organizationId: "org",
					projectId: "project",
					bindingName: "Sandbox",
					externalId: "task",
				},
				command: "agent",
				options: {
					processId: "launch-1",
					cwd: "/sandbox",
					env: { TASK: "one" },
				},
				...(session ? { sessionId: "session" } : {}),
			});
		},
	);
	test("does not retry ambiguous starts or replace the caller id on HTTP errors", async () => {
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ code: "process_uncertain" }, { status: 503 }),
		);
		const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		}).get("task");
		await expect(
			client.startProcess("agent", { processId: "launch-1" }),
		).rejects.toThrow("503");
		expect(fetch).toHaveBeenCalledOnce();
	});
}

describe("injected sandbox process contract", sdkTests);
