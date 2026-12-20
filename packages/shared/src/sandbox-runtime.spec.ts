import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, test, vi } from "vitest";

import { SANDBOX_RUNTIME_CODE } from "./sandbox-runtime.js";

import type { SandboxNamespace } from "./sandbox-types.js";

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
) => SandboxNamespace;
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
	test("advertises frozen namespace and client inspection without contacting the provider", () => {
		const fetch = vi.fn();
		const namespace = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		});
		expect(namespace.capabilities?.readOnlyInspection).toBe(true);
		expect(Object.isFrozen(namespace.capabilities)).toBe(true);
		const client = namespace.get("task");
		expect(client.capabilities?.readOnlyInspection).toBe(true);
		expect(Object.isFrozen(client.capabilities)).toBe(true);
		expect(
			Reflect.set(namespace.capabilities!, "readOnlyInspection", false),
		).toBe(false);
		expect(
			Reflect.set(client, "capabilities", { readOnlyInspection: false }),
		).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});
	test("inspect forwards only fixed read-only options with the bound scope", async () => {
		const inspection = {
			state: "stopped",
			knownStopped: true,
			reservation: "allocated",
			process: null,
			markerPresent: null,
		};
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json(inspection),
		);
		const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		}).get("task");
		const untrusted = {
			processId: "task-process",
			markerPath: "/sandbox/ready",
			scope: { projectId: "other" },
			command: "wake",
			launch: {
				capabilityProfile: "task-supervisor",
				envVars: { SECRET: "not-forwarded" },
			},
		};
		expect(await client.inspect(untrusted)).toEqual(inspection);
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://sandbox.test/v1/sandboxes/task/inspect");
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body))).toEqual({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "task",
			},
			processId: "task-process",
			markerPath: "/sandbox/ready",
		});
		expect(String(init.body)).not.toContain("not-forwarded");
	});
	test("inspect never falls back to waking getters or retries a provider failure", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ error: "Unavailable" }, { status: 503 }),
		);
		const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		}).get("task");
		await expect(client.inspect()).rejects.toThrow("503");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	test("get(id, { ttlSeconds }) sends the TTL only with actions that may launch", async () => {
		const fetch = vi.fn(async (url: string, _init: RequestInit) =>
			url.endsWith("/sessions")
				? Response.json({ sessionId: "session" })
				: Response.json({ stdout: "", stderr: "", exitCode: 0, success: true }),
		);
		const namespace = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		});
		expect(namespace.capabilities?.launchTtlSeconds).toBe(true);
		const client = namespace.get("task", { ttlSeconds: 120 });
		await client.exec("true");
		await client.writeFile("/tmp/a", "x");
		await client.startProcess("agent", { processId: "p" });
		await client.gitCheckout("https://example.test/repo.git");
		await (await client.createSession()).exec("true");
		await client.readFile("/tmp/a");
		await client.inspect();
		const bodies = fetch.mock.calls.map(([url, init]) => [
			url.replace("https://sandbox.test/v1/sandboxes/task/", ""),
			(JSON.parse(String(init.body)) as { launch?: unknown }).launch,
		]);
		expect(bodies).toEqual([
			["exec", { ttlSeconds: 120 }],
			["files/write", { ttlSeconds: 120 }],
			["processes/start", { ttlSeconds: 120 }],
			["git-checkout", { ttlSeconds: 120 }],
			["sessions", undefined],
			["exec", { ttlSeconds: 120 }],
			["files/read", undefined],
			["inspect", undefined],
		]);
		await namespace.get("plain").exec("true");
		expect(
			JSON.parse(String(fetch.mock.calls.at(-1)![1].body)),
		).not.toHaveProperty("launch");
	});
	test.each([0, -1, 1.5, Number.NaN, "60"])(
		"get(id, { ttlSeconds: %s }) is refused before any request",
		(ttlSeconds) => {
			const fetch = vi.fn();
			const namespace = initialize(
				"Sandbox",
				{ fetch },
				"https://sandbox.test",
				{ organizationId: "org", projectId: "project" },
			);
			expect(() =>
				namespace.get("task", { ttlSeconds: ttlSeconds as number }),
			).toThrow("positive integer");
			expect(fetch).not.toHaveBeenCalled();
		},
	);
}

describe("injected sandbox process contract", sdkTests);
