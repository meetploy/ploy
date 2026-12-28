import { describe, expect, it } from "vitest";

import {
	getSafeCallbackUrl,
	toAbsoluteCallbackUrl,
} from "./safe-callback-url.js";

describe("getSafeCallbackUrl", () => {
	it("keeps internal paths with query parameters", () => {
		expect(
			getSafeCallbackUrl(
				"/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fmeetploy%2Fploy",
			),
		).toBe(
			"/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fmeetploy%2Fploy",
		);
	});

	it.each([
		"https://example.com",
		"//example.com",
		"/\\example.com",
		"javascript:alert(1)",
	])("rejects unsafe callback %s", (value) => {
		expect(getSafeCallbackUrl(value)).toBe("/dashboard");
	});

	it("resolves callback paths against the UI origin", () => {
		expect(
			toAbsoluteCallbackUrl("/onboarding?step=1", "https://meetploy.com"),
		).toBe("https://meetploy.com/onboarding?step=1");
	});

	it("rejects control characters", () => {
		expect(getSafeCallbackUrl(`/new/${String.fromCharCode(0)}clone`)).toBe(
			"/dashboard",
		);
	});
});
