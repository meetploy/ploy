import { afterEach, describe, expect, it, vi } from "vitest";

import {
	resetSandboxCapabilities,
	sandboxLaunchTtlSupported,
} from "./sandbox-capabilities.js";

afterEach(() => resetSandboxCapabilities());

const service = (response: () => Promise<Response>) => ({
	fetch: vi.fn(async (_url: string, _init?: RequestInit) => await response()),
});

describe("sandbox launch TTL capability", () => {
	it("is true only when the sandbox service reports launchTtlSeconds: true", async () => {
		const boat = service(async () => Response.json({ launchTtlSeconds: true }));
		expect(await sandboxLaunchTtlSupported(boat, 0)).toBe(true);
		expect(boat.fetch).toHaveBeenCalledWith(
			"http://sandbox/v1/sandboxes/capabilities",
			expect.anything(),
		);
	});

	it.each([
		["docker (false)", async () => Response.json({ launchTtlSeconds: false })],
		[
			"a truthy non-boolean",
			async () => Response.json({ launchTtlSeconds: 1 }),
		],
		["an old service (404)", async () => new Response("", { status: 404 })],
		["a non-JSON body", async () => new Response("ok")],
		[
			"an unreachable service",
			async () => {
				throw new Error("connect ECONNREFUSED");
			},
		],
	])("is false for %s", async (_name, response) => {
		expect(await sandboxLaunchTtlSupported(service(response), 0)).toBe(false);
	});

	it("is false without a sandbox service", async () => {
		expect(await sandboxLaunchTtlSupported(undefined, 0)).toBe(false);
	});

	it("caches an answer briefly, a negative one shorter", async () => {
		const answers = [false, true];
		const svc = service(async () =>
			Response.json({ launchTtlSeconds: answers.shift() }),
		);
		expect(await sandboxLaunchTtlSupported(svc, 0)).toBe(false);
		expect(await sandboxLaunchTtlSupported(svc, 29_000)).toBe(false);
		expect(svc.fetch).toHaveBeenCalledTimes(1);
		expect(await sandboxLaunchTtlSupported(svc, 31_000)).toBe(true);
		expect(await sandboxLaunchTtlSupported(svc, 300_000)).toBe(true);
		expect(svc.fetch).toHaveBeenCalledTimes(2);
	});
});
