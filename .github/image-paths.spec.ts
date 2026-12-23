import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, posix } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	SKIPPED_PATTERNS,
	isSkipped,
	needsImages,
	patternToRegExp,
	trackedFiles,
} from "./image-paths.mts";

const tracked = trackedFiles();

describe("paths that need no images", () => {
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
		["the release workflow", true, [".github/workflows/release-images.yml"]],
		["this list", true, [".github/image-paths.mts"]],
		["no file at all", true, []],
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
		expect(needsImages(paths)).toBe(builds);
	});

	it("allows only patterns it can match", () => {
		for (const unsupported of ["!a.md", "a?.md", "[ab].md", "a+.md", "a/**"]) {
			expect(() => patternToRegExp(unsupported)).toThrow("Unsupported");
		}
	});

	it("has no pattern without a file, so none is left over or misspelled", () => {
		const unused = SKIPPED_PATTERNS.filter(
			(pattern) => !tracked.some((path) => patternToRegExp(pattern).test(path)),
		);
		expect(unused).toEqual([]);
	});

	it("builds for every file the workflow or a Dockerfile names", () => {
		const sources = tracked.filter((path) =>
			/^infra\/.*dockerfile$|workflows\/(?:release-)?images\.yml$/.test(path),
		);
		expect(sources.length).toBeGreaterThanOrEqual(6);
		const named = sources.flatMap((source) => {
			const text = readFileSync(source, "utf8");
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
});

type Conclusion = "success" | "failure" | "cancelled" | null;
interface FakeRun {
	commit: string;
	conclusion: Conclusion;
	/** Whether the images were handed over; a run that skips has no such job. */
	released?: boolean;
	startedAt?: number;
}

/** Runs the decision as the workflow does, in a repository of its own. */
describe("a push to main", () => {
	let root: string;
	let runs: FakeRun[];

	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=a", "-c", "user.email=a@example.com", ...args],
			{ cwd: root, encoding: "utf8", stdio: "pipe" },
		).trim();
	const head = () => git("rev-parse", "HEAD");
	const commit = (path: string, text: string) => {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), text);
		git("add", "--all");
		git("commit", "--quiet", "--no-verify", "--message", path);
		return head();
	};
	const run = (
		sha: string,
		conclusion: Conclusion,
		released = conclusion === "success",
		startedAt?: number,
	) => runs.push({ commit: sha, conclusion, released, startedAt });

	/** The decision for the checked out commit, as run `number`. */
	const decide = (number = runs.length + 1, answers = true) => {
		writeFileSync(
			join(root, ".git/runs.json"),
			JSON.stringify(
				runs
					.map((item, index) => ({
						id: index + 1,
						run_number: index + 1,
						head_sha: item.commit,
						status: item.conclusion ? "completed" : "in_progress",
						conclusion: item.conclusion,
						run_started_at: new Date(
							(item.startedAt ?? index) * 60_000,
						).toISOString(),
						released: item.released,
					}))
					.reverse(),
			),
		);
		const result = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				join(import.meta.dirname, "image-paths.mts"),
				"decide",
			],
			{
				cwd: root,
				encoding: "utf8",
				env: {
					PATH: `${join(root, ".git/bin")}${delimiter}${process.env.PATH}`,
					GITHUB_REPOSITORY: "owner/name",
					GITHUB_RUN_NUMBER: String(number),
					ANSWERS: String(answers),
				},
			},
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/^build=(?:true|false)\n$/);
		return { build: result.stdout === "build=true\n", reason: result.stderr };
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "image-paths-"));
		runs = [];
		git("init", "--quiet", "--initial-branch=main");
		// Stands in for the GitHub command line tool.
		mkdirSync(join(root, ".git/bin"));
		writeFileSync(
			join(root, ".git/bin/gh"),
			`#!${process.execPath}
const runs = JSON.parse(require("node:fs").readFileSync(".git/runs.json", "utf8"));
const [command, url] = process.argv.slice(2);
const jobs = /^repos\\/owner\\/name\\/actions\\/runs\\/(\\d+)\\/jobs\\?/.exec(url);
if (command !== "api" || process.env.ANSWERS !== "true") process.exit(1);
if (jobs) {
	const { conclusion, released } = runs.find((run) => run.id === Number(jobs[1]));
	console.log(JSON.stringify({ jobs: [
		{ name: "decide", conclusion: "success" },
		released
			? { name: "images / trigger-infra-update", conclusion }
			: { name: "images", conclusion: "skipped" },
	] }));
} else if (url.startsWith("repos/owner/name/actions/workflows/release-images.yml/runs?branch=main&event=push&")) {
	console.log(JSON.stringify({ workflow_runs: runs }));
} else process.exit(1);
`,
			{ mode: 0o755 },
		);
		run(commit("apps/api/src/a.ts", "1"), "success");
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("builds code and skips documentation and tests", () => {
		commit("docs/a.md", "1");
		expect(decide().build).toBe(false);
		commit("apps/api/src/a.spec.ts", "1");
		expect(decide().build).toBe(false);
		commit("apps/api/src/a.ts", "2");
		expect(decide().build).toBe(true);
	});

	it.each<Conclusion>(["failure", "cancelled", null])(
		"builds documentation after code whose build is %s",
		(conclusion) => {
			run(commit("apps/api/src/a.ts", "2"), conclusion);
			commit("docs/a.md", "1");
			expect(decide().build).toBe(true);
		},
	);

	it.each(["apps/api/src/a.spec.ts", "apps/docs/content/a.mdx"])(
		"builds a fix that touches only %s after a failed build",
		(path) => {
			git("checkout", "--quiet", "-b", "change");
			commit(path, "broken");
			commit("apps/api/src/a.ts", "2");
			git("checkout", "--quiet", "main");
			git("merge", "--quiet", "--squash", "change");
			git("commit", "--quiet", "--no-verify", "--message", "change");
			run(head(), "failure");
			commit(path, "fixed");
			expect(decide().build).toBe(true);
		},
	);

	it("keeps building through several failed and skipped pushes", () => {
		run(commit("apps/api/src/a.ts", "2"), "failure");
		run(commit("docs/a.md", "1"), "failure");
		commit("docs/a.md", "2");
		expect(decide().build).toBe(true);

		run(head(), "success");
		run(commit("docs/a.md", "3"), "success", false);
		commit("docs/a.md", "4");
		expect(decide().build).toBe(false);
	});

	it("does not take a skipped run for a released one", () => {
		run(commit("apps/api/src/a.ts", "2"), "success", false);
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("builds a revert while the reverted change is being built", () => {
		const released = head();
		run(commit("apps/api/src/a.ts", "2"), null);
		commit("apps/api/src/a.ts", "1");
		commit("docs/a.md", "1");
		expect(git("diff", "--name-only", released, "HEAD")).toBe("docs/a.md");
		expect(decide().build).toBe(true);
	});

	it("compares with what was released last, also after an older run again", () => {
		run(commit("apps/api/src/a.ts", "2"), "success");
		runs[0]!.startedAt = 10;
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("sees code in any commit of the push and in a merged branch", () => {
		commit("apps/api/src/a.ts", "2");
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);

		run(head(), "success");
		git("checkout", "--quiet", "-b", "branch");
		commit("apps/api/src/b.ts", "1");
		git("checkout", "--quiet", "main");
		commit("docs/a.md", "2");
		git("merge", "--quiet", "--no-verify", "--no-edit", "branch");
		expect(decide().build).toBe(true);
	});

	it("sees the old name of a renamed file", () => {
		run(
			commit("apps/ui/src/content/blog/a.md", "a long enough text"),
			"success",
		);
		mkdirSync(join(root, "docs"));
		git("mv", "apps/ui/src/content/blog/a.md", "docs/a.md");
		git("commit", "--quiet", "--no-verify", "--message", "rename");
		expect(decide().build).toBe(true);
	});

	it("builds when it cannot tell", () => {
		commit("docs/a.md", "1");
		expect(decide(2, false)).toEqual({
			build: true,
			reason: expect.stringContaining("the decision failed"),
		});

		runs = [];
		expect(decide().build).toBe(true);
		run("0".repeat(40), "success");
		expect(decide()).toEqual({
			build: true,
			reason: expect.stringContaining("not part of this history"),
		});
	});

	it("builds an empty commit", () => {
		git("commit", "--quiet", "--no-verify", "--allow-empty", "--message", "a");
		expect(decide().build).toBe(true);
	});

	it.each<[newer: Conclusion, build: boolean]>([
		[null, false],
		["success", false],
		["failure", true],
		["cancelled", true],
	])(
		"leaves its place to a newer push whose run is %s: builds %s",
		(newer, build) => {
			const own = commit("apps/api/src/a.ts", "2");
			run(own, null);
			run(commit("docs/a.md", "1"), newer);
			git("checkout", "--quiet", own);
			expect(decide(2).build).toBe(build);
		},
	);
});

describe("the workflows", () => {
	const read = (name: string) =>
		readFileSync(join(import.meta.dirname, "workflows", name), "utf8");

	it("start images only through the decision and one queue per branch", () => {
		const images = read("images.yml");
		expect(images).toContain("\non:\n  workflow_call:\n\njobs:\n");
		expect(images).toContain("\n  trigger-infra-update:\n");
		expect(images).not.toContain("concurrency:");

		const release = read("release-images.yml");
		const jobs = release.indexOf("\njobs:\n");
		expect(release.slice(0, jobs)).toContain(
			"\n  push:\n    branches:\n      - main\n      - hotfix\n",
		);
		expect(release.slice(0, jobs)).toContain("\n  release:\n");
		// On the workflow, the queue would also hold runs that skip.
		expect(release.slice(0, jobs)).not.toContain("concurrency");
		expect(release.match(/concurrency:/g)).toHaveLength(1);
		expect(release).toContain(
			"group: ${{ needs.decide.outputs.build == 'false' && format('images-skipped-{0}', github.run_id) || format('images-{0}', github.ref) }}",
		);
		expect(release).toContain(
			"if: ${{ !cancelled() && needs.decide.outputs.build != 'false' }}",
		);
		expect(release).toContain(
			"if: github.event_name == 'push' && github.ref == 'refs/heads/main' && github.run_attempt == 1",
		);
	});
});
