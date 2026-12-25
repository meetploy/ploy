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
	IMAGE_TEST_PATTERNS,
	SKIPPED_PATTERNS,
	isSkipped,
	needsImageTests,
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
		const unused = [...SKIPPED_PATTERNS, ...IMAGE_TEST_PATTERNS].filter(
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

describe("paths that need the image tests", () => {
	it.each<[name: string, tests: boolean, paths: string[]]>([
		["code of an app", false, ["apps/api/src/index.ts"]],
		["code and docs", false, ["packages/db/src/schema.ts", "infra/a.md"]],
		["a migration", false, ["packages/db/migrations/1_a/migration.sql"]],
		["a Dockerfile", true, ["infra/split.dockerfile"]],
		["a script an image runs", true, ["infra/handler-entrypoint.sh"]],
		["the Docker ignore list", true, [".dockerignore"]],
		["the lock file", true, ["pnpm-lock.yaml"]],
		["the root package file", true, ["package.json"]],
		["a nested package file", true, ["ee/apps/admin/package.json"]],
		["the tool versions", true, [".tool-versions"]],
		["the database init script", true, ["packages/db/init/init.sql"]],
		["an image test", true, [".github/test-split-docker.sh"]],
		["the workflow of an image test", true, [".github/workflows/scope.yml"]],
		["code and a dependency", true, ["apps/ui/a.ts", "apps/ui/package.json"]],
		["a file named like a package file", false, ["apps/ui/my-package.json"]],
		["no file at all", true, []],
	])("%s: tests %s", (_name, tests, paths) => {
		expect(needsImageTests(paths)).toBe(tests);
	});

	it("tests every file a Dockerfile copies by name", () => {
		const sources = tracked.filter((path) =>
			/^infra\/.*dockerfile$/.test(path),
		);
		const copied = sources.flatMap((source) =>
			[
				...readFileSync(source, "utf8").matchAll(
					/^(?:COPY|ADD) (?!.*--from)(.+) \S+$/gm,
				),
			].flatMap(([, files]) =>
				files!.split(" ").filter((file) => tracked.includes(file)),
			),
		);
		expect(copied).toContain("infra/start.sh");
		expect(copied.filter((path) => !needsImageTests([path]))).toEqual([]);
	});
});

type Conclusion = "success" | "failure" | "cancelled" | null;
interface FakeRun {
	commit: string;
	conclusion: Conclusion;
	/** Whether the images were handed over; a run that skips has no such job. */
	released: boolean;
	/** Minutes; by default every run starts and ends before the next one. */
	startedAt: number;
	endedAt: number;
	/** When an earlier attempt of the run handed its images over. */
	releasedBefore?: number;
	workflow: string;
	event: string;
	branch: string;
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
		other: Partial<FakeRun> = {},
	) => {
		const item: FakeRun = {
			commit: sha,
			conclusion,
			released: conclusion === "success",
			startedAt: runs.length * 10,
			endedAt: runs.length * 10 + 9,
			workflow: "release-images.yml",
			event: "push",
			branch: "main",
			...other,
		};
		runs.push(item);
		return item;
	};

	/** The decision for the checked out commit, as run `number`. */
	const decide = (number = runs.length + 1, answers = true) => {
		const yesterday = Date.now() - 24 * 60 * 60_000;
		const time = (minutes: number) =>
			new Date(yesterday + minutes * 60_000).toISOString();
		writeFileSync(
			join(root, ".git/runs.json"),
			JSON.stringify(
				runs
					.map((item, index) => ({
						id: index + 1,
						run_number: index + 1,
						path: `.github/workflows/${item.workflow}`,
						event: item.event,
						head_branch: item.branch,
						head_sha: item.commit,
						status: item.conclusion ? "completed" : "in_progress",
						conclusion: item.conclusion,
						created_at: time(index * 10),
						run_started_at: time(item.startedAt),
						updated_at: time(item.endedAt),
						jobs: [
							...(item.releasedBefore === undefined
								? []
								: [
										{
											name: "images / trigger-infra-update",
											conclusion: "success",
											completed_at: time(item.releasedBefore),
										},
									]),
							item.released
								? {
										name: `${item.workflow === "images.yml" ? "" : "images / "}trigger-infra-update`,
										conclusion: item.conclusion,
										completed_at: item.conclusion && time(item.endedAt),
									}
								: {
										name: "images",
										conclusion: "skipped",
										completed_at: time(item.endedAt),
									},
						],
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
const [command, address] = process.argv.slice(2);
const url = new URL(address, "https://example.com/");
const query = url.searchParams;
if (command !== "api" || process.env.ANSWERS !== "true") process.exit(1);
const page = (name, items) => {
	const size = Number(query.get("per_page") ?? 30);
	const start = (Number(query.get("page") ?? 1) - 1) * size;
	console.log(JSON.stringify({ total_count: items.length, [name]: items.slice(start, start + size) }));
};
const jobs = /^\\/repos\\/owner\\/name\\/actions\\/runs\\/(\\d+)\\/jobs$/.exec(url.pathname);
const workflow = /^\\/repos\\/owner\\/name\\/actions\\/workflows\\/([\\w.-]+)\\/runs$/.exec(url.pathname);
if (jobs) {
	const all = runs.find((run) => run.id === Number(jobs[1])).jobs;
	page("jobs", query.get("filter") === "all" ? all : all.slice(-1));
} else if (workflow) {
	const since = query.get("created");
	if (since && !since.startsWith(">=")) process.exit(1);
	page("workflow_runs", runs.filter((run) =>
		run.path === ".github/workflows/" + workflow[1] &&
		(query.get("branch") ?? run.head_branch) === run.head_branch &&
		(query.get("event") ?? run.event) === run.event &&
		(!since || Date.parse(run.created_at) >= Date.parse(since.slice(2)))));
} else process.exit(1);
`,
			{ mode: 0o755 },
		);
		run(commit("apps/api/src/a.ts", "1"), "success");
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	/** The decision about the image tests for the checked out commit. */
	const test = () => {
		const { status, stdout } = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				join(import.meta.dirname, "image-paths.mts"),
				"test",
			],
			{ cwd: root, encoding: "utf8" },
		);
		expect(status).toBe(0);
		return stdout;
	};

	it("tests the images of what main does not have yet", () => {
		expect(test()).toBe("run=true\n"); // origin/main is not known
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		expect(test()).toBe("run=true\n"); // nothing changed
		git("checkout", "--quiet", "-b", "queue");
		commit("apps/api/src/a.ts", "2");
		expect(test()).toBe("run=false\n");
		commit("infra/split.dockerfile", "1");
		expect(test()).toBe("run=true\n");
		// The next change in the merge queue still counts the one before it.
		commit("apps/api/src/a.ts", "3");
		expect(test()).toBe("run=true\n");
		git("update-ref", "refs/remotes/origin/main", "HEAD^");
		expect(test()).toBe("run=false\n");
	});

	it("does not test what only main has", () => {
		git("branch", "change");
		commit("infra/split.dockerfile", "1");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		git("checkout", "--quiet", "change");
		commit("apps/api/src/a.ts", "2");
		git("merge", "--quiet", "--no-edit", "main");
		expect(test()).toBe("run=false\n");
	});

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
		run(commit("docs/a.md", "3"), "success", { released: false });
		commit("docs/a.md", "4");
		expect(decide().build).toBe(false);
	});

	it("does not take a skipped run for a released one", () => {
		run(commit("apps/api/src/a.ts", "2"), "success", { released: false });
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
		Object.assign(runs[0]!, { startedAt: 20, endedAt: 29 });
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("builds while an older run is repeated", () => {
		run(commit("apps/api/src/a.ts", "2"), "success");
		Object.assign(runs[0]!, {
			conclusion: null,
			released: false,
			startedAt: 20,
			endedAt: 21,
		});
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("builds while an earlier failed run is repeated", () => {
		const failed = run(commit("apps/api/src/a.ts", "2"), "failure");
		run(commit("apps/api/src/a.ts", "3"), "success");
		Object.assign(failed, { conclusion: null, startedAt: 30, endedAt: 31 });
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("knows a release from an earlier attempt of a run", () => {
		run(commit("apps/api/src/a.ts", "2"), "success");
		run(commit("docs/a.md", "1"), "success", { released: false });
		Object.assign(runs[0]!, {
			conclusion: "failure",
			released: false,
			releasedBefore: 35,
			startedAt: 40,
			endedAt: 45,
		});
		commit("docs/a.md", "2");
		expect(decide()).toEqual({
			build: true,
			reason: expect.stringContaining(`since ${runs[0]!.commit}`),
		});
	});

	it("orders releases by their end, not by their start", () => {
		run(commit("apps/api/src/a.ts", "2"), "success");
		Object.assign(runs[0]!, { startedAt: 5, endedAt: 25 });
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("skips while a repeated run needs the same images", () => {
		run(commit("docs/a.md", "1"), "success");
		Object.assign(runs[0]!, { conclusion: null, startedAt: 20, endedAt: 21 });
		commit("docs/a.md", "2");
		expect(decide().build).toBe(false);
	});

	describe.each(["release-images.yml", "images.yml"])(
		"with a hotfix from %s",
		(workflow) => {
			const hotfix = { workflow, branch: "hotfix" };
			const commitHotfix = () => {
				git("checkout", "--quiet", "-b", "hotfix", runs[0]!.commit);
				const fix = commit("apps/api/src/b.ts", "1");
				git("checkout", "--quiet", "main");
				return fix;
			};

			it.each<Conclusion>(["success", "failure", null])(
				"builds after or during a hotfix without the latest code: %s",
				(conclusion) => {
					run(commit("apps/api/src/a.ts", "2"), "success");
					run(commitHotfix(), conclusion, hotfix);
					commit("docs/a.md", "1");
					expect(decide().build).toBe(true);
				},
			);

			it("skips again once main was released after it", () => {
				run(commitHotfix(), "success", hotfix);
				run(commit("apps/api/src/a.ts", "2"), "success");
				commit("docs/a.md", "1");
				expect(decide().build).toBe(false);
			});

			it("does not leave its place to a hotfix", () => {
				const own = commit("apps/api/src/a.ts", "2");
				run(own, null);
				run(commitHotfix(), null, hotfix);
				expect(decide(2).build).toBe(true);
			});
		},
	);

	it.each<Conclusion>(["success", null])(
		"builds after a commit that main no longer has: %s",
		(conclusion) => {
			const released = head();
			run(commit("apps/api/src/a.ts", "2"), conclusion);
			git("reset", "--quiet", "--hard", released);
			commit("docs/a.md", "1");
			expect(decide().build).toBe(true);
		},
	);

	it("builds when the commit of an unfinished run is unknown", () => {
		run("0".repeat(40), null);
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("sees code that a merge left out", () => {
		git("checkout", "--quiet", "-b", "branch");
		commit("docs/a.md", "1");
		git("checkout", "--quiet", "main");
		run(commit("apps/api/src/a.ts", "2"), "success");
		git("checkout", "--quiet", "branch");
		git("merge", "--quiet", "--no-edit", "--strategy=ours", "main");
		git("branch", "--force", "main", "branch");
		git("checkout", "--quiet", "main");
		expect(decide().build).toBe(true);
	});

	it.each<Conclusion>(["success", "failure", null])(
		"builds after or during a release of an older commit: %s",
		(conclusion) => {
			const older = head();
			run(commit("apps/api/src/a.ts", "2"), "success");
			run(older, conclusion, {
				event: "release",
				branch: "v1.0.0",
				released: false,
			});
			commit("docs/a.md", "1");
			expect(decide().build).toBe(true);

			run(head(), "success");
			commit("docs/a.md", "2");
			expect(decide().build).toBe(conclusion === null);
		},
	);

	it.each<Conclusion>(["success", null])(
		"builds after two pushes whose builds changed places: %s",
		(conclusion) => {
			const older = run(commit("apps/api/src/a.ts", "2"), conclusion);
			run(commit("apps/api/src/a.ts", "3"), "success");
			Object.assign(older, { startedAt: 11, endedAt: 39 });
			commit("docs/a.md", "1");
			expect(decide().build).toBe(true);
		},
	);

	it("builds documentation after a failed handover", () => {
		run(commit("apps/api/src/a.ts", "2"), "failure", { released: true });
		commit("docs/a.md", "1");
		expect(decide().build).toBe(true);
	});

	it("finds a repeated run behind more than 100 newer ones", () => {
		const first = runs[0]!;
		for (let index = 0; index < 100; index++) {
			run(first.commit, "success", { released: false });
		}
		run(commit("apps/api/src/a.ts", "2"), "success");
		Object.assign(first, { conclusion: null, startedAt: 1100, endedAt: 1101 });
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
		// A running build is never cancelled.
		expect(release.match(/cancel-in-progress:.*/g)).toEqual([
			"cancel-in-progress: false",
		]);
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
