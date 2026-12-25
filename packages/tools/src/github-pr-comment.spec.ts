import { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	createOrUpdateConsolidatedPrComment,
	formatConsolidatedPrCommentBody,
} from "./github-pr-comment.js";

const mocks = vi.hoisted(() => ({
	findFirst: vi.fn(),
	update: vi.fn(),
	returning: vi.fn(),
	error: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: { githubPrComment: { findFirst: mocks.findFirst } },
		update: () => ({ set: () => ({ where: mocks.update }) }),
		insert: () => ({
			values: () => ({
				onConflictDoNothing: () => ({ returning: mocks.returning }),
			}),
		}),
	},
	eq: vi.fn(),
	tables: { githubPrComment: {} },
}));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: mocks.error },
}));

const octokit = new Octokit();
const updateComment = vi.spyOn(octokit.rest.issues, "updateComment");
const createComment = vi.spyOn(octokit.rest.issues, "createComment");
const deleteComment = vi.spyOn(octokit.rest.issues, "deleteComment");
const projects = [
	{
		projectName: "app",
		state: "success" as const,
		branchPreviewUrl: "app---preview.example.com",
		shaPreviewUrl: "app--abcdef0.example.com",
		deploymentId: "deployment",
		isPrivate: false,
	},
];
const report = (entries = projects) =>
	createOrUpdateConsolidatedPrComment(
		octokit,
		"acme",
		"app",
		1,
		"repo",
		"preview",
		"abcdef0",
		entries,
	);

beforeEach(() => {
	vi.resetAllMocks();
	mocks.findFirst.mockResolvedValue({ id: "record", commentId: 123 });
	mocks.update.mockResolvedValue(undefined);
	updateComment.mockResolvedValue(
		{} as Awaited<ReturnType<typeof octokit.rest.issues.updateComment>>,
	);
	createComment.mockResolvedValue({ data: { id: 456 } } as Awaited<
		ReturnType<typeof octokit.rest.issues.createComment>
	>);
	deleteComment.mockResolvedValue(
		{} as Awaited<ReturnType<typeof octokit.rest.issues.deleteComment>>,
	);
	mocks.returning.mockResolvedValue([{ id: "new-record" }]);
});

describe("PR comment reporting", () => {
	it("returns success only after updating the comment and its record", async () => {
		await expect(report()).resolves.toBe(true);
		expect(updateComment).toHaveBeenCalledWith(
			expect.objectContaining({
				comment_id: 123,
				body: expect.stringContaining("All deployments successful!"),
			}),
		);
		expect(mocks.update).toHaveBeenCalledOnce();
	});
	it("reports a GitHub permission failure without failing the deployment", async () => {
		const error = Object.assign(
			new Error("Resource not accessible by integration"),
			{ status: 403 },
		);
		updateComment.mockRejectedValue(error);
		await expect(report()).resolves.toBe(false);
		expect(mocks.update).not.toHaveBeenCalled();
		expect(mocks.error).toHaveBeenCalledWith(
			"Failed to create/update consolidated PR comment",
			error,
		);
	});
	it("reports an empty comment as skipped", async () => {
		await expect(report([])).resolves.toBe(false);
		expect(updateComment).not.toHaveBeenCalled();
	});
	it("returns success after creating a comment", async () => {
		mocks.findFirst.mockResolvedValue(undefined);
		await expect(report()).resolves.toBe(true);
		expect(createComment).toHaveBeenCalledOnce();
	});
	it("updates the winning comment after a concurrent creation", async () => {
		mocks.findFirst
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce({ commentId: 789 });
		mocks.returning.mockResolvedValue([]);
		await expect(report()).resolves.toBe(true);
		expect(deleteComment).toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 456 }),
		);
		expect(updateComment).toHaveBeenCalledWith(
			expect.objectContaining({ comment_id: 789 }),
		);
	});
	it("does not report success when the concurrent winner has disappeared", async () => {
		mocks.findFirst.mockResolvedValue(undefined);
		mocks.returning.mockResolvedValue([]);
		await expect(report()).resolves.toBe(false);
		expect(updateComment).not.toHaveBeenCalled();
	});
});

describe("the note on private previews", () => {
	const app = projects[0];
	const web = { ...app, projectName: "web" };

	it("explains the sign-in only when a preview asks for one", () => {
		expect(formatConsolidatedPrCommentBody([app])).not.toContain("private");
		expect(formatConsolidatedPrCommentBody([app, web])).not.toContain(
			"private",
		);
	});

	it("covers every preview or names the private ones", () => {
		const open = "they open after signing in to Ploy as a member";
		expect(
			formatConsolidatedPrCommentBody([{ ...app, isPrivate: true }]),
		).toContain(`\n\n🔒 These previews are private: ${open}`);
		expect(
			formatConsolidatedPrCommentBody([app, { ...web, isPrivate: true }]),
		).toContain(`\n\n🔒 Previews of web are private: ${open}`);
	});
});
