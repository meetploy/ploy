import { beforeEach, describe, expect, test, vi } from "vitest";

import { verifyDeploymentSource } from "./deployment-source.js";

const { credentials, checkout, dispose, publish } = vi.hoisted(() => ({
	credentials: vi.fn(),
	checkout: vi.fn(),
	dispose: vi.fn(),
	publish: vi.fn(),
}));
vi.mock("./clone-credentials.js", () => ({
	resolveCloneCredentials: credentials,
}));
vi.mock("./migration-source.js", () => ({ checkoutVerifiedCommit: checkout }));
vi.mock("@meetploy/db", async (importOriginal) => ({
	...(await importOriginal<object>()),
	db: {
		update: () => ({
			set: (values: unknown) => ({ where: () => publish(values) }),
		}),
	},
}));

const repository = {
	id: "repo",
	defaultBranch: "main",
	cloneUrl: "https://github.com/example/app.git",
} as Parameters<typeof verifyDeploymentSource>[0];
const project = { id: "project", repositoryId: "repo" };
const deployment = {
	id: "deployment",
	projectId: "project",
	branch: "feature",
	commitSha: "a".repeat(40),
};

beforeEach(() => {
	vi.resetAllMocks();
	credentials.mockResolvedValue({
		cloneUrl: repository.cloneUrl,
		auth: "read-only",
	});
	checkout.mockResolvedValue({ dispose });
	dispose.mockResolvedValue(undefined);
});

function repositorySourceTrustTests() {
	test.each(["main", "feature", "manual", "v1"])(
		"verifies repository provenance for display label %s before publishing trust",
		async (branch) => {
			await verifyDeploymentSource(repository, project, {
				...deployment,
				branch,
			});
			expect(checkout).toHaveBeenCalledWith({
				cloneUrl: repository.cloneUrl,
				token: "read-only",
				branch,
				commitSha: deployment.commitSha,
				verification:
					branch === repository.defaultBranch ? "branch" : "repository",
			});
			expect(dispose).toHaveBeenCalledOnce();
			expect(publish).toHaveBeenCalledWith({ sourceVerified: true });
			expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(
				publish.mock.invocationCallOrder[0],
			);
		},
	);
	test("a fork-only or arbitrary SHA cannot publish source trust", async () => {
		checkout.mockRejectedValue(
			new Error("Commit is not reachable from repository branches or tags"),
		);
		await expect(
			verifyDeploymentSource(repository, project, deployment),
		).rejects.toThrow("not reachable from repository branches or tags");
		expect(publish).not.toHaveBeenCalled();
	});
	test.each([
		[{ ...project, repositoryId: "different" }, deployment],
		[project, { ...deployment, projectId: "different" }],
	])(
		"rejects mismatched project/repository identities before obtaining credentials",
		async (target, build) => {
			await expect(
				verifyDeploymentSource(repository, target, build),
			).rejects.toThrow("does not belong");
			expect(credentials).not.toHaveBeenCalled();
			expect(checkout).not.toHaveBeenCalled();
			expect(publish).not.toHaveBeenCalled();
		},
	);
	test("a real production branch named manual still requires branch ancestry", async () => {
		await verifyDeploymentSource(
			{ ...repository, defaultBranch: "manual" },
			project,
			{ ...deployment, branch: "manual" },
		);
		expect(checkout).toHaveBeenCalledWith(
			expect.objectContaining({ branch: "manual", verification: "branch" }),
		);
	});
	test("failed checkout disposal does not publish source trust", async () => {
		dispose.mockRejectedValue(new Error("cleanup failed"));
		await expect(
			verifyDeploymentSource(repository, project, deployment),
		).rejects.toThrow("cleanup failed");
		expect(publish).not.toHaveBeenCalled();
	});
	test("production ancestry rejection never publishes source trust", async () => {
		checkout.mockRejectedValue(
			new Error("Commit is not on the production branch main"),
		);
		await expect(
			verifyDeploymentSource(repository, project, {
				...deployment,
				branch: "main",
			}),
		).rejects.toThrow("not on the production branch main");
		expect(checkout).toHaveBeenCalledWith(
			expect.objectContaining({ branch: "main", verification: "branch" }),
		);
		expect(publish).not.toHaveBeenCalled();
	});
}

describe("deployment source trust", repositorySourceTrustTests);
