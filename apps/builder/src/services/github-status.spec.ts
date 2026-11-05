import { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { updateConsolidatedPrCommentForCommit } from "./github-status.js";

const mocks = vi.hoisted(() => ({
	comment: vi.fn(),
	info: vi.fn(),
}));
vi.mock("@meetploy/db", () => {
	const query = {
		from: () => query,
		innerJoin: () => query,
		where: () => query,
		limit: async () => [{ fullName: "acme/app" }],
		orderBy: async () => [
			{
				deployment: {
					id: "deployment",
					status: "success",
					prNumber: 1,
					sanitizedBranch: "preview",
				},
				project: {
					id: "project",
					name: "app",
					deploymentUrl: "app",
					organizationId: "org",
				},
			},
		],
	};
	return {
		db: { select: () => query, selectDistinctOn: () => query },
		and: vi.fn(),
		eq: vi.fn(),
		desc: vi.fn(),
		DeploymentStatus: {
			SUCCESS: "success",
			FAILURE: "failure",
			TIMEOUT: "timeout",
		},
		tables: { repository: {}, project: {}, deployment: {} },
	};
});
vi.mock("@meetploy/logger", () => ({
	logger: { info: mocks.info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("@meetploy/shared", () => ({
	getUiUrl: () => "https://ploy.example.com",
}));
vi.mock("@meetploy/tools", () => ({
	createOrUpdateConsolidatedPrComment: mocks.comment,
}));

beforeEach(() => vi.resetAllMocks());

describe("consolidated PR comment status", () => {
	it("does not log a successful sync when GitHub rejects the comment", async () => {
		mocks.comment.mockResolvedValue(false);
		await updateConsolidatedPrCommentForCommit(
			new Octokit(),
			"repo",
			"abcdef0",
			"preview",
		);
		expect(mocks.comment).toHaveBeenCalledOnce();
		expect(mocks.info).not.toHaveBeenCalledWith(
			"Updated consolidated PR comment",
			expect.anything(),
		);
	});
	it("logs successful updates", async () => {
		mocks.comment.mockResolvedValue(true);
		await updateConsolidatedPrCommentForCommit(
			new Octokit(),
			"repo",
			"abcdef0",
			"preview",
		);
		expect(mocks.info).toHaveBeenCalledWith(
			"Updated consolidated PR comment",
			expect.objectContaining({ prNumber: 1 }),
		);
	});
});
