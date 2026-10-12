import { beforeEach, describe, expect, it, vi } from "vitest";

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
		expect(STATUS_TOKEN_PERMISSIONS.contents).toBe("read");
	});

	it("falls back to the owner's token without a GitHub App", async () => {
		appToken.mockRejectedValue(new Error("GitHub App credentials missing"));
		userToken.mockResolvedValue("user-token");

		await expect(resolveStatusToken(repository)).resolves.toBe("user-token");
		expect(userToken).toHaveBeenCalledWith("owner");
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
