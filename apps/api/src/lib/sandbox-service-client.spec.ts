import { afterEach, describe, expect, test, vi } from "vitest";

import {
	fetchSandboxGuards,
	getSandboxServiceBaseUrl,
} from "./sandbox-service-client.js";

describe("fetchSandboxGuards", () => {
	afterEach(() => vi.unstubAllGlobals());
	const read = async (body: object, status = 200) => {
		vi.stubGlobal("fetch", async () => Response.json(body, { status }));
		return await fetchSandboxGuards();
	};
	test("keeps the guards it knows, and finds none in an older service", async () => {
		expect(await read({ guards: ["resume-only", "later"] })).toEqual([
			"resume-only",
		]);
		expect(await read({ launchTtlSeconds: true })).toEqual([]);
		expect(await read({ guards: "resume-only" })).toEqual([]);
	});
	test("does not take a failed answer for an older service", async () => {
		await expect(read({}, 500)).rejects.toThrow("status 500");
	});
});

describe("sandbox-service-client", () => {
	test("uses the configured SANDBOX_URL when present", () => {
		expect(getSandboxServiceBaseUrl("http://custom-sandbox:8080")).toBe(
			"http://custom-sandbox:8080",
		);
	});

	test("strips a trailing slash", () => {
		expect(getSandboxServiceBaseUrl("http://custom-sandbox:8080/")).toBe(
			"http://custom-sandbox:8080",
		);
	});

	test("falls back to the local default when unset", () => {
		expect(getSandboxServiceBaseUrl(undefined)).toBe("http://localhost:4006");
		expect(getSandboxServiceBaseUrl("")).toBe("http://localhost:4006");
	});
});
