import { describe, expect, test } from "vitest";

import { RepositoryProvider } from "@meetploy/db";

import { PloySourceProvider } from "./ploy-provider.js";

import type { PloyGitBackend } from "./backend.js";
import type { Repository } from "./types.js";

const mainSha = "1".repeat(40);
const tagSha = "2".repeat(40);

function fakeBackend(): PloyGitBackend {
	const commits = new Map([
		[mainSha, { sha: mainSha, message: "main head" }],
		[tagSha, { sha: tagSha, message: "tagged" }],
		["refs/tags/v1", { sha: tagSha, message: "tagged" }],
	]);
	return {
		kind: "local",
		createRepo: async () => {},
		deleteRepo: async () => {},
		cloneUrl: (id) => `https://git.example/${id}.git`,
		getRemoteUrl: async (id, { permissions }) =>
			`https://t:${permissions.join("+")}@git.example/${id}.git`,
		getImportRemoteUrl: async (id) => `https://t:import@git.example/${id}.git`,
		listCommits: async (_id, { branch }) =>
			branch === "main" ? [{ sha: mainSha, message: "main head" }] : [],
		getCommit: async (_id, sha) =>
			commits.get(sha) ??
			[...commits.values()].find((commit) => commit.sha.startsWith(sha)) ??
			null,
		listBranches: async () => [{ name: "main", headSha: mainSha }],
		listFiles: async () => ["ploy.yaml"],
		readFile: async () => "kind: worker",
	};
}

const repository = {
	id: "repo1",
	provider: RepositoryProvider.PLOY,
	storageRepoId: "org1/app",
	defaultBranch: "main",
	cloneUrl: "https://git.example/org1/app.git",
} as Repository;

describe("PloySourceProvider", () => {
	const provider = new PloySourceProvider(repository, fakeBackend());

	test("resolves full and short SHAs", async () => {
		await expect(provider.resolveRef(mainSha)).resolves.toMatchObject({
			sha: mainSha,
			refType: "sha",
			branch: "manual",
		});
		await expect(provider.resolveRef("1111111")).resolves.toMatchObject({
			sha: mainSha,
		});
	});

	test("resolves branches and tags", async () => {
		await expect(provider.resolveRef("main")).resolves.toEqual({
			sha: mainSha,
			branch: "main",
			message: "main head",
			refType: "branch",
		});
		await expect(provider.resolveRef("v1")).resolves.toMatchObject({
			sha: tagSha,
			refType: "tag",
		});
	});

	test("rejects unknown refs", async () => {
		await expect(provider.resolveRef("nope")).rejects.toThrow(
			/Could not resolve ref/,
		);
	});

	test("reads the head commit of the default branch", async () => {
		await expect(provider.getHeadCommit()).resolves.toEqual({
			sha: mainSha,
			message: "main head",
		});
		await expect(provider.getHeadCommit("other")).resolves.toBeNull();
	});

	test("mints read-only clone credentials", async () => {
		await expect(
			provider.getCloneCredentials({ ttlSeconds: 60 }),
		).resolves.toEqual({
			cloneUrl: "https://git.example/org1/app.git",
			username: "t",
			token: "read",
		});
	});
});
