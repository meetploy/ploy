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

describe("deployment source trust", () => {
	test("verifies the exact commit on its own repository branch before publishing trust", async () => {
		await verifyDeploymentSource(repository, project, deployment);
		expect(checkout).toHaveBeenCalledWith({
			cloneUrl: repository.cloneUrl,
			token: "read-only",
			branch: "feature",
			commitSha: deployment.commitSha,
		});
		expect(dispose).toHaveBeenCalledOnce();
		expect(publish).toHaveBeenCalledWith({ sourceVerified: true });
		expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(
			publish.mock.invocationCallOrder[0],
		);
	});
	test("a fork-only or arbitrary SHA cannot publish source trust", async () => {
		checkout.mockRejectedValue(
			new Error("Commit is not on the repository branch"),
		);
		await expect(
			verifyDeploymentSource(repository, project, deployment),
		).rejects.toThrow("not on the repository branch");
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
});
