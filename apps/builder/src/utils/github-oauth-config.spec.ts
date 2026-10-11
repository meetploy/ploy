import { describe, expect, it } from "vitest";

import {
	describeGitHubTokenFailure,
	missingGitHubOAuthConfig,
} from "./github-oauth-config.js";

// Regression: the production builder had no GITHUB_CLIENT_ID/SECRET, so it
// could never refresh an expired GitHub user token and told users to reconnect
// GitHub instead.
describe("GitHub OAuth builder config", () => {
	it("lists the missing refresh credentials", () => {
		expect(missingGitHubOAuthConfig({})).toEqual([
			"GITHUB_CLIENT_ID",
			"GITHUB_CLIENT_SECRET",
		]);
		expect(
			missingGitHubOAuthConfig({
				GITHUB_CLIENT_ID: "Iv23fixture",
				GITHUB_CLIENT_SECRET: " ",
			}),
		).toEqual(["GITHUB_CLIENT_SECRET"]);
		expect(
			missingGitHubOAuthConfig({
				GITHUB_CLIENT_ID: "Iv23fixture",
				GITHUB_CLIENT_SECRET: "fixture-secret",
			}),
		).toEqual([]);
	});

	it("blames the builder config instead of the user when it can't refresh", () => {
		expect(describeGitHubTokenFailure({})).toContain(
			"GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are not configured on the builder",
		);
		expect(
			describeGitHubTokenFailure({
				GITHUB_CLIENT_ID: "Iv23fixture",
				GITHUB_CLIENT_SECRET: "fixture-secret",
			}),
		).toBe(
			"No GitHub token found. Please reconnect your GitHub account to continue deployments.",
		);
	});
});
