import { describe, expect, test } from "vitest";

import { constructPloyUrls } from "./url-validation.js";

const urls = (
	branch: string,
	deploymentProtection?: "none" | "previews" | "all",
	customDomain?: string,
) =>
	constructPloyUrls("app", "abcdef1234", branch, "ploy.test", customDomain, {
		deploymentProtection,
		defaultBranch: "main",
	});

describe("the recommended URL of a deployment", () => {
	test("is the branch URL while branch URLs are public", () => {
		expect(urls("main").url).toBe("http://app---main.ploy.test");
		expect(urls("main", "none").url).toBe("http://app---main.ploy.test");
	});

	test("is the live URL on the live branch once branch URLs are private", () => {
		expect(urls("main", "previews").url).toBe("http://app.ploy.test");
		expect(urls("main", "all").url).toBe("http://app.ploy.test");
		expect(urls("main", "previews").branchUrl).toBe(
			"http://app---main.ploy.test",
		);
	});

	test("stays the branch URL of a private preview", () => {
		expect(urls("feature", "previews").url).toBe(
			"http://app---feature.ploy.test",
		);
	});

	test("is the custom domain in every case", () => {
		for (const protection of ["none", "previews"] as const) {
			expect(urls("main", protection, "example.com").url).toBe(
				"http://example.com",
			);
		}
	});
});
