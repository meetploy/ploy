import { describe, expect, test } from "vitest";

import { getSandboxServiceBaseUrl } from "./sandbox-service-client.js";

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
