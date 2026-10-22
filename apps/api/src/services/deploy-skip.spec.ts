import { describe, expect, it, vi } from "vitest";

import { createDeploySkipChecker } from "./deploy-skip.js";

import type { SourceFileReader } from "@meetploy/source";

function fakeReader(files: Record<string, string>) {
	const readFile = vi.fn(
		async (path: string): Promise<string | null> => files[path] ?? null,
	);
	const reader: SourceFileReader = {
		listFiles: async () => Object.keys(files),
		readFile,
	};
	return { reader, readFile };
}

const project = {
	id: "p1",
	ployConfigPath: null,
	baseDirectory: null,
	base: null,
	deployIgnoredBranches: null,
	deploySkipMarkers: [],
};

describe("createDeploySkipChecker", () => {
	it("skips on a default marker without reading ploy.yaml", async () => {
		const { reader, readFile } = fakeReader({});
		const check = createDeploySkipChecker({
			branch: "assets/pr-1",
			commitSha: "abc",
			commitMessage: "chore: screenshots [skip deploy]",
			reader,
		});

		await expect(check(project)).resolves.toBe(
			"commit message contains [skip deploy]",
		);
		expect(readFile).not.toHaveBeenCalled();
	});

	it("applies the project's ignored branches pattern", async () => {
		const { reader } = fakeReader({});
		const check = createDeploySkipChecker({
			branch: "assets/pr-1",
			commitSha: "abc",
			commitMessage: "chore: screenshots",
			reader,
		});

		await expect(
			check({ ...project, deployIgnoredBranches: "^assets/" }),
		).resolves.toBe("branch matches ignored branches pattern ^assets/");
		await expect(check(project)).resolves.toBeNull();
	});

	it("reads rules from the project's ploy.yaml, resolving extends", async () => {
		const { reader, readFile } = fakeReader({
			"ploy.yaml":
				"kind: static\nbuild: x\ndeploy:\n  skip_markers: ['[wip]']\n",
			"apps/web/ploy.yaml":
				"extends: ../../ploy.yaml\ndeploy:\n  ignored_branches: ^dependabot/\n",
		});
		const check = createDeploySkipChecker({
			branch: "dependabot/npm/x",
			commitSha: "abc",
			commitMessage: "build(deps): bump [wip]",
			reader,
		});

		await expect(
			check({ ...project, ployConfigPath: "apps/web/ploy.yaml" }),
		).resolves.toBe(
			"branch matches ignored branches pattern ^dependabot/ (ploy.yaml)",
		);
		await expect(check(project)).resolves.toBe(
			"commit message contains [wip] (ploy.yaml)",
		);
		expect(
			readFile.mock.calls.filter(([path]) => path === "ploy.yaml"),
		).toHaveLength(1);
	});

	it("prefers the base directory's ploy.yaml for legacy projects", async () => {
		const { reader } = fakeReader({
			"ploy.yaml": "kind: static\nbuild: x\n",
			"apps/ui/ploy.yaml":
				"kind: static\nbuild: x\ndeploy:\n  ignored_branches: ^assets/\n",
		});
		const check = createDeploySkipChecker({
			branch: "assets/pr-1",
			commitSha: "abc",
			commitMessage: "chore",
			reader,
		});

		await expect(
			check({ ...project, baseDirectory: "apps/ui" }),
		).resolves.toMatch(/\^assets\//);
	});

	it("deploys when ploy.yaml is missing or invalid", async () => {
		const { reader } = fakeReader({ "ploy.yaml": "extends: missing.yaml\n" });
		const check = createDeploySkipChecker({
			branch: "main",
			commitSha: "abc",
			commitMessage: "feat: x",
			reader,
		});

		await expect(check(project)).resolves.toBeNull();
		await expect(
			check({ ...project, ployConfigPath: "nope/ploy.yaml" }),
		).resolves.toBeNull();
	});

	it("applies workspace rules to every project, read once", async () => {
		const { reader, readFile } = fakeReader({
			"ploy-workspace.yaml":
				"exclude: [examples/**]\ndeploy:\n  ignored_branches: ^assets/\n",
			"apps/ui/ploy.yaml": "kind: nextjs\n",
		});
		const check = createDeploySkipChecker({
			branch: "assets/pr-1",
			commitSha: "abc",
			commitMessage: "chore: screenshots",
			reader,
		});

		await expect(
			check({ ...project, ployConfigPath: "apps/ui/ploy.yaml" }),
		).resolves.toBe(
			"branch matches ignored branches pattern ^assets/ (ploy-workspace.yaml)",
		);
		await expect(check({ ...project, id: "p2" })).resolves.toMatch(
			/ploy-workspace\.yaml/,
		);
		expect(
			readFile.mock.calls.filter(([path]) => path === "ploy-workspace.yaml"),
		).toHaveLength(1);
	});

	it("falls back to the default branch when the pushed commit has no config", async () => {
		const readFile = vi.fn(
			async (path: string, ref: string): Promise<string | null> =>
				ref === "main" && path === "ploy-workspace.yaml"
					? "deploy:\n  ignored_branches: ^assets/\n"
					: null,
		);
		const reader: SourceFileReader = { listFiles: async () => [], readFile };
		const check = createDeploySkipChecker({
			branch: "assets/pr-1",
			commitSha: "orphan",
			commitMessage: "chore: screenshots",
			defaultBranch: "main",
			reader,
		});

		await expect(check(project)).resolves.toMatch(/\^assets\//);
		expect(readFile).toHaveBeenCalledWith("ploy-workspace.yaml", "orphan");
		expect(readFile).toHaveBeenCalledWith("ploy-workspace.yaml", "main");
	});
});
