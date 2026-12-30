import { describe, expect, it } from "vitest";

import {
	buildGitHubAppInstallUrl,
	isDeployButtonAttemptExpired,
	isDeploymentLeaseExpired,
	isDefinitiveGitHubResponseError,
	isGitHubAppAccessResponseError,
	normalizeEnvironmentKeys,
	parseEnvironmentKeys,
	parseGitHubRepositoryUrl,
	validateEnvironmentLink,
	validateGitHubRepositoryName,
} from "./deploy-button.js";

describe("deploy attempt leases", () => {
	it("only expires deploying attempts after five minutes", () => {
		const now = new Date("2026-08-18T12:00:00.000Z");

		expect(
			isDeploymentLeaseExpired(new Date("2026-08-18T11:55:00.000Z"), now),
		).toBe(true);
		expect(
			isDeploymentLeaseExpired(new Date("2026-08-18T11:55:00.001Z"), now),
		).toBe(false);
	});
});

describe("GitHub response errors", () => {
	it("only treats HTTP client errors as definitive", () => {
		expect(isDefinitiveGitHubResponseError(400)).toBe(true);
		expect(isDefinitiveGitHubResponseError(422)).toBe(true);
		expect(isDefinitiveGitHubResponseError(499)).toBe(true);
		expect(isDefinitiveGitHubResponseError(500)).toBe(false);
		expect(isDefinitiveGitHubResponseError(null)).toBe(false);
	});

	it("recognizes responses caused by missing GitHub App access", () => {
		expect(isGitHubAppAccessResponseError(401)).toBe(true);
		expect(isGitHubAppAccessResponseError(403)).toBe(true);
		expect(isGitHubAppAccessResponseError(404)).toBe(true);
		expect(isGitHubAppAccessResponseError(422)).toBe(false);
		expect(isGitHubAppAccessResponseError(500)).toBe(false);
		expect(isGitHubAppAccessResponseError(null)).toBe(false);
	});
});

describe("deploy attempt expiration", () => {
	const expiredAt = new Date("2026-08-18T11:00:00.000Z");
	const now = new Date("2026-08-18T12:00:00.000Z");

	it("expires attempts that have not created a repository", () => {
		expect(
			isDeployButtonAttemptExpired(
				{
					expiresAt: expiredAt,
					status: "creating_repository",
					repositoryId: null,
				},
				now,
			),
		).toBe(true);
	});

	it("keeps post-creation and completed attempts resumable", () => {
		expect(
			isDeployButtonAttemptExpired(
				{
					expiresAt: expiredAt,
					status: "awaiting_installation",
					repositoryId: "repo_1",
				},
				now,
			),
		).toBe(false);
		expect(
			isDeployButtonAttemptExpired(
				{
					expiresAt: expiredAt,
					status: "completed",
					repositoryId: null,
				},
				now,
			),
		).toBe(false);
	});
});

describe("parseGitHubRepositoryUrl", () => {
	it("accepts GitHub repository roots", () => {
		expect(
			parseGitHubRepositoryUrl("https://github.com/meetploy/ploy.git"),
		).toEqual({ owner: "meetploy", repository: "ploy" });
	});

	it.each([
		"http://github.com/meetploy/ploy",
		"https://gitlab.com/meetploy/ploy",
		"https://user@github.com/meetploy/ploy",
		"https://github.com/meetploy/ploy/tree/main",
		"https://github.com/meetploy/ploy?ref=main",
	])("rejects unsupported repository URL %s", (value) => {
		expect(() => parseGitHubRepositoryUrl(value)).toThrow();
	});
});

describe("environment variables", () => {
	it("normalizes and deduplicates keys", () => {
		expect(parseEnvironmentKeys("API_KEY, DATABASE_URL,API_KEY")).toEqual([
			"API_KEY",
			"DATABASE_URL",
		]);
	});

	it("rejects invalid keys and excessive lists", () => {
		expect(() => normalizeEnvironmentKeys(["lowercase"])).toThrow();
		expect(() => normalizeEnvironmentKeys(["PLOY_URL"])).toThrow();
		expect(() =>
			normalizeEnvironmentKeys(
				Array.from({ length: 21 }, (_, index) => `KEY_${String(index)}`),
			),
		).toThrow(/at most 20/);
	});
});

describe("deploy button validation", () => {
	it("validates repository names and HTTPS documentation links", () => {
		expect(validateGitHubRepositoryName("my-app")).toBe("my-app");
		expect(validateEnvironmentLink("https://example.com/keys")).toBe(
			"https://example.com/keys",
		);
		expect(() => validateGitHubRepositoryName("my app")).toThrow();
		expect(() => validateEnvironmentLink("javascript:alert(1)")).toThrow();
	});

	it("builds a scoped GitHub App installation URL", () => {
		const url = new URL(
			buildGitHubAppInstallUrl({
				appName: "ploy-test",
				attemptId: "attempt_1",
				targetAccountId: 123,
				repositoryId: 456,
			}),
		);

		expect(url.pathname).toBe("/apps/ploy-test/installations/new/permissions");
		expect(url.searchParams.get("suggested_target_id")).toBe("123");
		expect(url.searchParams.get("repository_ids[]")).toBe("456");
		expect(url.searchParams.get("state")).toBe("attempt_1");
	});
});
