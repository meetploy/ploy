import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SourceAuthError } from "@meetploy/source";

import {
	createStatusReporter,
	resolveStatusToken,
	STATUS_TOKEN_PERMISSIONS,
} from "./github-status-reporter.js";

import type * as Db from "@meetploy/db";

const { appToken, userToken, createOctokit, createDeployment } = vi.hoisted(
	() => ({
		appToken: vi.fn(),
		userToken: vi.fn(),
		createOctokit: vi.fn((auth: string) => ({ auth })),
		createDeployment: vi.fn(),
	}),
);

vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof Db>()),
	db: {
		select: () => ({
			from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
		}),
		update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
	},
	getGitHubAppInstallationToken: appToken,
	getGitHubToken: userToken,
}));
vi.mock("./github-status.js", () => ({
	createOctokit,
	createGitHubDeployment: createDeployment,
	getDeploymentEnvironmentUrl: vi.fn(),
	updateAggregatedCommitStatus: vi.fn(),
	updateConsolidatedPrCommentForCommit: vi.fn(),
	updateGitHubDeploymentStatus: vi.fn(),
}));

const repository = {
	id: "repo",
	userId: "owner",
	fullName: "acme/app",
	provider: "github",
	defaultBranch: "main",
} as Parameters<typeof createStatusReporter>[0];
const context = {
	deploymentId: "deployment",
	projectId: "project",
	commitSha: "a".repeat(40),
	branch: "main",
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("GITHUB_APP_ID", "123");
	vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "test-private-key");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

// Regression: deployment reporting used the repository owner's OAuth token.
// Those expire after 8 hours and the builder (which has no OAuth client
// secret) can't refresh them, so deployments failed with "No GitHub token
// found. Please reconnect your GitHub account" although the GitHub App could
// report everything itself.
describe("deployment status token", () => {
	it("uses a repository-scoped GitHub App token without touching the user token", async () => {
		appToken.mockResolvedValue("app-token");

		await expect(resolveStatusToken(repository)).resolves.toBe("app-token");
		expect(appToken).toHaveBeenCalledWith("repo", {
			permissions: STATUS_TOKEN_PERMISSIONS,
		});
		expect(userToken).not.toHaveBeenCalled();
	});

	it("never asks for write access to the repository contents", () => {
		expect(STATUS_TOKEN_PERMISSIONS).toEqual({
			contents: "read",
			deployments: "write",
			statuses: "write",
			pull_requests: "write",
			issues: "write",
		});
	});

	it("falls back to the owner's token without a GitHub App", async () => {
		vi.stubEnv("GITHUB_APP_ID", "");
		vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "");
		userToken.mockResolvedValue("user-token");

		await expect(resolveStatusToken(repository)).resolves.toBe("user-token");
		expect(userToken).toHaveBeenCalledWith("owner");
		expect(appToken).not.toHaveBeenCalled();
	});

	it.each(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"])(
		"does not use OAuth with partial App configuration: %s",
		async (missing) => {
			vi.stubEnv(missing, "");
			appToken.mockResolvedValue(null);
			await expect(resolveStatusToken(repository)).resolves.toBeNull();
			expect(userToken).not.toHaveBeenCalled();
		},
	);

	it("does not fall back to OAuth when the App has lost repository access", async () => {
		appToken.mockResolvedValue(null);
		await expect(resolveStatusToken(repository)).resolves.toBeNull();
		expect(userToken).not.toHaveBeenCalled();
	});

	it("does not fall back to OAuth when minting fails", async () => {
		appToken.mockRejectedValue(new Error("installation suspended"));
		await expect(resolveStatusToken(repository)).resolves.toBeNull();
		expect(userToken).not.toHaveBeenCalled();
	});

	it("renews reporting auth after an hour-long build", async () => {
		vi.useFakeTimers();
		appToken
			.mockResolvedValueOnce("start-token")
			.mockResolvedValue("finish-token");
		const reporter = createStatusReporter(repository);
		await reporter.onStart(context);
		vi.advanceTimersByTime(60 * 60_000);
		await reporter.onSuccess(context);
		expect(createOctokit).toHaveBeenNthCalledWith(1, "start-token");
		expect(createOctokit).toHaveBeenNthCalledWith(2, "finish-token");
		expect(userToken).not.toHaveBeenCalled();
	});

	it("resolves fresh auth for failure and timeout events", async () => {
		appToken.mockResolvedValue("app-token");
		const reporter = createStatusReporter(repository);
		await reporter.onStart(context);
		await reporter.onFailure(context, "build failed");
		await reporter.onTimeout(context);
		expect(appToken).toHaveBeenCalledTimes(3);
	});

	it("starts a deployment with an expired user token", async () => {
		appToken.mockResolvedValue("app-token");
		userToken.mockResolvedValue(null);

		await createStatusReporter(repository).onStart(context);

		expect(createOctokit).toHaveBeenCalledWith("app-token");
		expect(createDeployment).toHaveBeenCalledWith(
			{ auth: "app-token" },
			"acme",
			"app",
			context.commitSha,
			"main",
			true,
			"project",
		);
	});

	it("fails the start only when no credential exists", async () => {
		appToken.mockResolvedValue(null);
		userToken.mockResolvedValue(null);

		await expect(
			createStatusReporter(repository).onStart(context),
		).rejects.toBeInstanceOf(SourceAuthError);
	});
});
