import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import type * as Source from "@meetploy/source";

const { repositories } = vi.hoisted(() => ({
	repositories: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		db: {
			query: {
				repository: {
					findFirst: vi.fn(
						async ({ where }: { where: { id: { eq: string } } }) =>
							repositories.get(where.id.eq),
					),
				},
			},
		},
		getGitHubToken: vi.fn(async () => null),
	};
});

vi.mock("@meetploy/source", async (importOriginal) => {
	const actual = await importOriginal<typeof Source>();
	return {
		...actual,
		getSourceProvider: (repository: { cloneUrl: string }) => ({
			getCloneCredentials: async () => ({
				cloneUrl: repository.cloneUrl,
				username: "x-access-token",
				token: "source-token",
			}),
		}),
		getPloyGitBackend: () => ({
			getImportRemoteUrl: async () =>
				`file://${String(repositories.get("target")?.path)}`,
		}),
	};
});

const { copyRepositoryHistory } = await import(
	"./source-migration-processor.js"
);

const env = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, env }).toString().trim();

describe("copyRepositoryHistory", () => {
	let root: string;
	let sourceDir: string;
	let targetDir: string;
	let headSha: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "ploy-migration-spec-"));
		const work = join(root, "work");
		sourceDir = join(root, "source.git");
		targetDir = join(root, "target.git");
		git(root, "init", "--bare", "--initial-branch=main", sourceDir);
		git(root, "init", "--bare", "--initial-branch=main", targetDir);
		git(root, "init", "--initial-branch=main", work);
		await writeFile(join(work, "ploy.yaml"), "kind: worker\n");
		git(work, "add", ".");
		git(work, "commit", "-m", "first");
		git(work, "tag", "v1");
		git(work, "checkout", "-b", "feature");
		await writeFile(join(work, "README.md"), "hi\n");
		git(work, "add", ".");
		git(work, "commit", "-m", "feature work");
		git(work, "checkout", "main");
		headSha = git(work, "rev-parse", "main");
		git(work, "push", sourceDir, "main", "feature", "--tags");

		repositories.set("from", {
			id: "from",
			cloneUrl: `file://${sourceDir}`,
			defaultBranch: "main",
		});
		repositories.set("target", {
			id: "target",
			storageRepoId: "org/app",
			cloneUrl: `file://${targetDir}`,
			defaultBranch: "main",
			path: targetDir,
		});
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	test("copies every branch and tag and cleans up the mirror", async () => {
		const workDir = join(root, "builds");
		execFileSync("mkdir", ["-p", workDir]);
		await copyRepositoryHistory(
			{
				id: "m1",
				kind: "github_to_ploy",
				fromRepositoryId: "from",
				toRepositoryId: "target",
				requestedByUserId: null,
			} as never,
			workDir,
		);

		expect(git(root, "--git-dir", targetDir, "rev-parse", "main")).toBe(
			headSha,
		);
		expect(
			git(root, "--git-dir", targetDir, "rev-parse", "feature"),
		).toHaveLength(40);
		expect(git(root, "--git-dir", targetDir, "tag")).toBe("v1");
		expect(execFileSync("ls", [workDir]).toString().trim()).toBe("");
	});

	test("fails without credentials for a GitHub target", async () => {
		await expect(
			copyRepositoryHistory(
				{
					id: "m2",
					kind: "ploy_to_github",
					fromRepositoryId: "from",
					toRepositoryId: "target",
					requestedByUserId: "user-1",
				} as never,
				root,
			),
		).rejects.toThrow(/GitHub authentication failed/);
	});
});
