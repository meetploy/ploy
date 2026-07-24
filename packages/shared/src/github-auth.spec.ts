import { describe, expect, it } from "vitest";

import { GITHUB_AUTH_ERROR_MESSAGE, isGitHubAuthError } from "./github-auth.js";

describe("isGitHubAuthError", () => {
	it("matches octokit 401 responses", () => {
		expect(
			isGitHubAuthError("Bad credentials - https://docs.github.com/rest"),
		).toBe(true);
		expect(isGitHubAuthError("Requires authentication")).toBe(true);
	});

	it("matches the missing token and canonical messages", () => {
		expect(
			isGitHubAuthError(
				"No GitHub token found. Please reconnect your GitHub account.",
			),
		).toBe(true);
		expect(isGitHubAuthError(GITHUB_AUTH_ERROR_MESSAGE)).toBe(true);
	});

	it("ignores unrelated failures", () => {
		expect(isGitHubAuthError("Build failed: exit code 1")).toBe(false);
		expect(isGitHubAuthError("Not Found")).toBe(false);
		expect(isGitHubAuthError(null)).toBe(false);
		expect(isGitHubAuthError(undefined)).toBe(false);
	});
});
