import { describe, expect, it } from "vitest";

import { __test__ } from "./dev-ai.js";

describe("dev ai helpers", () => {
	it("parses common GitHub remote URL formats", () => {
		expect(
			__test__.parseRepositoryFullName("https://github.com/meetploy/ploy.git"),
		).toBe("meetploy/ploy");
		expect(
			__test__.parseRepositoryFullName("git@github.com:meetploy/ploy.git"),
		).toBe("meetploy/ploy");
		expect(
			__test__.parseRepositoryFullName(
				"ssh://git@github.com/meetploy/ploy.git",
			),
		).toBe("meetploy/ploy");
	});

	it("formats a manual login URL from the API URL", () => {
		expect(__test__.getManualLoginUrl("https://api.meetploy.com")).toBe(
			"https://meetploy.com/login",
		);
		expect(__test__.getManualLoginUrl("http://localhost:4002")).toBe(
			"http://localhost:3002/login",
		);
	});

	it("includes the manual login page in the auth error", () => {
		expect(__test__.formatAuthError("https://api.meetploy.com"))
			.toMatchInlineSnapshot(`
				"AI bindings are enabled in ploy.yaml, but local dev is not authenticated.

				Run:
				  ploy auth login

				Login page: https://meetploy.com/login
				If browser launch fails, 'ploy auth login' will print the OAuth URL you can open manually."
			`);
	});
});
