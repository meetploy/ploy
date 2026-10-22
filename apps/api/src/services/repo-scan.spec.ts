import { describe, expect, it, vi } from "vitest";

import { createGitHubFileReader } from "@meetploy/source";

import { scanRepositoryForPloyProjects } from "./repo-scan.js";

import type { Octokit } from "@octokit/rest";

function fakeOctokit(files: Record<string, string>) {
	const getContent = vi.fn(async ({ path }: { path: string }) => {
		const content = files[path];
		if (content === undefined) {
			throw new Error("Not Found");
		}
		return {
			data: {
				type: "file",
				encoding: "base64",
				content: Buffer.from(content).toString("base64"),
			},
		};
	});
	const octokit = {
		rest: {
			git: {
				getTree: vi.fn(async () => ({
					data: {
						truncated: false,
						tree: Object.keys(files).map((path) => ({ path, type: "blob" })),
					},
				})),
			},
			repos: { getContent },
		},
	} as unknown as Octokit;
	return {
		octokit: createGitHubFileReader(octokit, "acme", "inferray"),
		getContent,
	};
}

describe("scanRepositoryForPloyProjects", () => {
	it("detects a variant that only extends the root config and overrides bindings", async () => {
		const { octokit, getContent } = fakeOctokit({
			"ploy.yaml": "kind: worker\nname: inferray\ndb:\n  DB: inferray\n",
			"deploy/kr/ploy.yaml": "extends: ../../ploy.yaml\ndb:\n  DB: instagewe\n",
			"src/index.ts": "export default {};",
		});

		const scan = await scanRepositoryForPloyProjects(
			octokit,
			"inferray",
			"main",
		);

		expect(scan.invalid).toEqual([]);
		expect(scan.projects).toEqual([
			{
				configPath: "deploy/kr/ploy.yaml",
				dir: "deploy/kr",
				name: "kr",
				config: { kind: "worker", db: { DB: "instagewe" } },
				extends: "ploy.yaml",
			},
			{
				configPath: "ploy.yaml",
				dir: ".",
				name: "inferray",
				config: { kind: "worker", name: "inferray", db: { DB: "inferray" } },
			},
		]);
		// The shared parent is fetched once.
		expect(
			getContent.mock.calls.filter(([args]) => args.path === "ploy.yaml"),
		).toHaveLength(1);
	});

	it("reports an empty ploy.yaml as invalid", async () => {
		const { octokit } = fakeOctokit({ "apps/web/ploy.yaml": "# todo\n" });

		const scan = await scanRepositoryForPloyProjects(
			octokit,
			"inferray",
			"main",
		);

		expect(scan.projects).toEqual([]);
		expect(scan.invalid).toEqual([
			{ path: "apps/web/ploy.yaml", reason: "apps/web/ploy.yaml is empty" },
		]);
	});

	it("reports a variant whose parent config is missing as invalid", async () => {
		const { octokit } = fakeOctokit({
			"deploy/kr/ploy.yaml": "extends: ../../ploy.yaml\n",
		});

		const scan = await scanRepositoryForPloyProjects(
			octokit,
			"inferray",
			"main",
		);

		expect(scan.projects).toEqual([]);
		expect(scan.invalid).toEqual([
			{
				path: "deploy/kr/ploy.yaml",
				reason:
					"'extends' in deploy/kr/ploy.yaml points to ploy.yaml, which does not exist",
			},
		]);
	});
});
