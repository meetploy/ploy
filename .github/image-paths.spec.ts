import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
	changedFiles,
	createSkipCheck,
	patternToRegExp,
	readSkippedPatterns,
	trackedFiles,
} from "./image-paths.mts";

const patterns = readSkippedPatterns();
const { isSkipped, startsBuild } = createSkipCheck(patterns);
const tracked = trackedFiles();

describe("images workflow path filter", () => {
	it.each<[name: string, builds: boolean, paths: string[]]>([
		["only a unit test", false, ["apps/api/src/utils/abuse-ip.spec.ts"]],
		["only an e2e test", false, ["examples/cache-simple/build.e2e.ts"]],
		["only docs for developers", false, ["docs/plans/plan.md", "AGENTS.md"]],
		["only a skill", false, ["skills/cache/SKILL.md"]],
		[
			"only texts of the documentation site",
			false,
			["apps/docs/content/workers/cache.mdx", "apps/docs/content/meta.json"],
		],
		["a test and docs", false, ["packages/db/src/a.spec.ts", "docs/a.md"]],
		["a test and code", true, ["apps/api/src/a.spec.ts", "apps/api/src/a.ts"]],
		["docs and code", true, ["docs/a.md", "packages/shared/src/index.ts"]],
		["a new app", true, ["apps/new/src/index.ts"]],
		["a new top-level folder", true, ["something-new/file"]],
		["docs in a new top-level folder", true, ["something-new/README.md"]],
		["a test in a new top-level folder", true, ["something-new/a.spec.ts"]],
		["a new kind of test file", true, ["apps/api/src/a.test.ts"]],
		["a new file in the root", true, ["new.md"]],
		["a deleted code file", true, ["apps/api/src/removed.ts"]],
		["a Dockerfile", true, ["infra/split.dockerfile"]],
		["a sandbox Dockerfile", true, ["infra/sandbox/build.dockerfile"]],
		["the Docker ignore list", true, [".dockerignore"]],
		["the lock file", true, ["pnpm-lock.yaml"]],
		["the workspace file", true, ["pnpm-workspace.yaml"]],
		["the root package file", true, ["package.json"]],
		["a package file", true, ["packages/db/package.json"]],
		["a migration", true, ["packages/db/migrations/1_a/migration.sql"]],
		["the images workflow", true, [".github/workflows/images.yml"]],
		["the hotfix workflow", true, [".github/workflows/images-hotfix.yml"]],
		["a script of the workflow", true, [".github/tag-image-digests.sh"]],
		[
			"code with test in its name",
			true,
			["examples/nextjs-sentry/app/api/sentry-test/route.ts"],
		],
		["an image check", true, [".github/test-runtime-image.mjs"]],
		["code with spec in its name", true, ["packages/x/src/openapi-spec.ts"]],
		["a fixture that code imports", true, ["packages/x/src/a.fixture.ts"]],
		["code in a folder named like a text", true, ["apps/ui/a.md/route.ts"]],
		["code in a folder named like a test", true, ["apps/ui/a.spec.ts/b.ts"]],
		["a template's readme", true, ["templates/worker/README.md"]],
		["a template's test", true, ["templates/worker/src/a.spec.ts"]],
		["a changelog entry", true, ["apps/ui/src/content/changelog/a.md"]],
		["a blog post", true, ["apps/ui/src/content/blog/a.md"]],
		["a legal text", true, ["apps/ui/src/content/legal/terms.md"]],
		["a public text", true, ["apps/docs/public/agent-setup/prompt.md"]],
		["docs inside the CLI package", true, ["packages/cli/docs/index.md"]],
		["code of the documentation site", true, ["apps/docs/app/page.tsx"]],
		["code next to its texts", true, ["apps/docs/content/a/chart.tsx"]],
	])("%s: builds %s", (_name, builds, paths) => {
		expect(startsBuild(paths)).toBe(builds);
	});

	it("reads the whole list and allows only patterns it can test", () => {
		const workflow = readFileSync(".github/workflows/images.yml", "utf8");
		const list = workflow.split("paths-ignore:\n")[1]!.split("\n\n")[0]!;
		expect(patterns).toHaveLength(list.match(/^\s+- /gm)!.length);
		expect(new Set(patterns).size).toBe(patterns.length);
		for (const unsupported of ["!a.md", "a?.md", "[ab].md", "a+.md", "a/**"]) {
			expect(() => patternToRegExp(unsupported)).toThrow("Unsupported");
		}
	});

	it("has no pattern without a file, so none is left over or misspelled", () => {
		const unused = patterns.filter(
			(pattern) => !tracked.some((path) => patternToRegExp(pattern).test(path)),
		);
		expect(unused).toEqual([]);
	});

	it("builds for every file the workflow or a Dockerfile names", () => {
		const sources = tracked.filter((path) =>
			/^infra\/.*dockerfile$|workflows\/images/.test(path),
		);
		expect(sources.length).toBeGreaterThanOrEqual(6);
		const named = sources.flatMap((source) => {
			const text = readFileSync(source, "utf8")
				.split("paths-ignore:")[0]!
				.concat(readFileSync(source, "utf8").split("\nconcurrency:")[1] ?? "");
			return tracked.filter((path) => text.includes(path));
		});
		expect(named).toContain(".github/tag-image-digests.sh");
		expect([...sources, ...named].filter(isSkipped)).toEqual([]);
	});

	it("skips no file that other code imports or reads by a relative path", () => {
		const skipped = new Set(tracked.filter(isSkipped));
		const uses: string[] = [];
		for (const source of tracked) {
			if (skipped.has(source) || !/\.(?:[cm]?[jt]sx?|json)$/.test(source)) {
				continue;
			}
			const text = readFileSync(source, "utf8");
			for (const [, relative] of text.matchAll(/["'`](\.[\w./-]+)["'`]/g)) {
				const target = posix.join(posix.dirname(source), relative!);
				for (const path of [
					target,
					`${target}.ts`,
					target.replace(/\.js$/, ".ts"),
				]) {
					if (skipped.has(path)) {
						uses.push(`${source} uses ${path}`);
					}
				}
			}
		}
		expect(uses).toEqual([]);
	});

	it("stays below the number of files GitHub compares", () => {
		// GitHub looks at the first 3,000 files of a push. While fewer can be
		// skipped, even if all of them moved, a larger push always builds.
		expect(tracked.filter(isSkipped).length * 2).toBeLessThan(3_000);
	});

	it("filters pushes to main only; releases and hotfix always build", () => {
		const images = readFileSync(".github/workflows/images.yml", "utf8");
		const triggers = images.slice(0, images.indexOf("\nconcurrency:"));
		expect(triggers).toContain("\n  release:\n    types: [published]\n");
		expect(triggers).toContain("\n  push:\n    branches:\n      - main\n    #");
		expect(images.match(/paths-ignore:/g)).toHaveLength(1);

		const hotfix = readFileSync(".github/workflows/images-hotfix.yml", "utf8");
		expect(hotfix).toContain("\n  push:\n    branches:\n      - hotfix\n\n");
		expect(hotfix).toContain("uses: ./.github/workflows/images.yml\n");
		expect(hotfix).not.toContain("paths");
	});
});

describe("a push", () => {
	const repository = mkdtempSync(join(tmpdir(), "image-paths-"));
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=a", "-c", "user.email=a@example.com", ...args],
			{ cwd: repository, encoding: "utf8", stdio: "pipe" },
		).trim();
	const commit = (path: string, text: string) => {
		writeFileSync(join(repository, path), text);
		git("add", "--all");
		git("commit", "--quiet", "--no-verify", "--message", path);
		return git("rev-parse", "HEAD");
	};
	const builds = (before: string, after: string) =>
		startsBuild(changedFiles(before, after, repository));

	afterAll(() => rmSync(repository, { recursive: true, force: true }));

	it("counts every commit and merged branch since the last push", () => {
		git("init", "--quiet", "--initial-branch=main");
		const start = commit("code.ts", "1");
		const docs = commit("README.md", "1");
		expect(builds(start, docs)).toBe(false);

		// The first push after a skipped one.
		const code = commit("code.ts", "2");
		expect(builds(docs, code)).toBe(true);

		// Code first, documentation last.
		commit("code.ts", "3");
		const several = commit("README.md", "2");
		expect(builds(code, several)).toBe(true);

		git("checkout", "--quiet", "-b", "branch");
		commit("other.ts", "1");
		git("checkout", "--quiet", "main");
		const own = commit("README.md", "3");
		git("merge", "--quiet", "--no-verify", "--no-edit", "branch");
		expect(builds(own, git("rev-parse", "HEAD"))).toBe(true);

		// Code that is renamed to look like a test is still a removed code file.
		const merged = git("rev-parse", "HEAD");
		git("mv", "other.ts", "AGENTS.md");
		git("commit", "--quiet", "--no-verify", "--message", "rename");
		expect(builds(merged, git("rev-parse", "HEAD"))).toBe(true);
	});
});
