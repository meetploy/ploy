import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Decides for release-images.yml whether a push to main needs new images, and
 * for scope.yml whether a change has to pass the Docker image tests.
 *
 *     node .github/image-paths.mts decide
 *     node .github/image-paths.mts test
 *     node .github/image-paths.mts history [number of merges] [revision]
 *
 * `history` lists the merges that would have needed no new images.
 */

/**
 * Files that no image needs. Everything else builds, so a new or unknown path
 * does too. `*` stands for a part of a name, a double one for any folders.
 */
export const SKIPPED_PATTERNS = [
	// Tests. Unlike these folders, templates/ is copied into images whole.
	"apps/**/*.spec.ts",
	"apps/**/*.e2e.ts",
	"apps/**/__snapshots__/*.snap",
	"examples/**/*.e2e.ts",
	"packages/**/*.spec.ts",
	"packages/**/*.e2e.ts",
	"vitest/setup/*.ts",
	// Documentation for people and agents who work on the repository.
	".agents/**/*.md",
	".github/*.md",
	"AGENTS.md",
	"CLAUDE.md",
	"README.md",
	"apps/*/README.md",
	"apps/builder/AUTH-PROVISIONING.md",
	"docs/**/*.md",
	"docs/seo/data/*.csv",
	"ee/README.md",
	"ee/apps/*/README.md",
	"examples/*/README.md",
	"infra/*.md",
	"infra/standalone/README.md",
	"packages/*/README.md",
	"packages/email/*.md",
	// Skills are installed from the repository, not from an image.
	"skills/**/*.md",
	// Texts and menus of the documentation site.
	"apps/docs/content/**/*.mdx",
	"apps/docs/content/**/meta.json",
];

/**
 * Files that can break an image without breaking the build: Docker files, what
 * they copy by name, dependencies, build settings and the tests themselves.
 */
export const IMAGE_TEST_PATTERNS = [
	".dockerignore",
	".github/**/*",
	".npmrc",
	".tool-versions",
	"**/package.json",
	"infra/**/*",
	"packages/db/init/*",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"tsconfig.json",
	"turbo.json",
];

export function patternToRegExp(pattern: string): RegExp {
	if (!/^(?:\*\*\/|[\w.-]*(?:\*(?!\*)[\w.-]*)*(?:\/|$))+$/.test(pattern)) {
		throw new Error(`Unsupported pattern: ${pattern}`);
	}
	const source = pattern
		.replaceAll(".", "\\.")
		.replaceAll("**/", "(?:.+/)?")
		.replaceAll(/(?<!\.)\*/g, "[^/]*");
	return new RegExp(`^${source}$`);
}

const expressions = SKIPPED_PATTERNS.map(patternToRegExp);
const imageTestExpressions = IMAGE_TEST_PATTERNS.map(patternToRegExp);

export const isSkipped = (path: string): boolean =>
	expressions.some((expression) => expression.test(path));

/** A push without any file, such as an empty commit, asks for a build. */
export const needsImages = (paths: string[]): boolean =>
	paths.length === 0 || paths.some((path) => !isSkipped(path));

/** A change without any file is tested, as nothing is known about it. */
export const needsImageTests = (paths: string[]): boolean =>
	paths.length === 0 ||
	paths.some(
		(path) =>
			!isSkipped(path) &&
			imageTestExpressions.some((expression) => expression.test(path)),
	);

function git(...args: string[]): string[] {
	return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1e8 })
		.split("\0")
		.filter(Boolean);
}

export const trackedFiles = (): string[] => git("ls-files", "-z");

/** Every path a commit after `from` touched, also if it was reverted since. */
export const touchedFiles = (from: string, to: string): string[] =>
	git(
		"log",
		"-z",
		"-m",
		"--first-parent",
		"--no-renames",
		"--name-only",
		"--format=",
		`${from}..${to}`,
	);

/** Whether the images of a commit differ from those of the pushed one. */
function hasOtherImages(commit: string): boolean {
	try {
		const paths = git(
			"diff",
			"-z",
			"--no-renames",
			"--name-only",
			commit,
			"HEAD",
		);
		return paths.some((path) => !isSkipped(path));
	} catch {
		// A commit that is not known here, for example after a force-push.
		return true;
	}
}

interface Run {
	id: number;
	run_number: number;
	head_sha: string;
	status: string;
	conclusion: string | null;
	updated_at: string;
}

interface Job {
	name: string;
	conclusion: string | null;
	completed_at: string | null;
}

function github<T>(path: string): T {
	const url = `repos/${process.env.GITHUB_REPOSITORY}/actions/${path}`;
	const options = {
		encoding: "utf8",
		maxBuffer: 1e8,
		timeout: 60_000,
	} as const;
	return JSON.parse(execFileSync("gh", ["api", url], options)) as T;
}

/** GitHub repeats runs for 30 days. Older ones no longer change anything. */
const RUN_AGE_MS = 31 * 24 * 60 * 60_000;

function listRuns(workflow: string, filter = ""): Run[] {
	const since = new Date(Date.now() - RUN_AGE_MS).toISOString();
	const runs: Run[] = [];
	for (let page = 1; ; page++) {
		const { workflow_runs: found } = github<{ workflow_runs: Run[] }>(
			`workflows/${workflow}/runs?created=%3E%3D${since}&per_page=100&page=${page}${filter}`,
		);
		runs.push(...found);
		if (found.length < 100) {
			return runs;
		}
	}
}

/**
 * All that build images, for any branch or release. Branches from before
 * release-images.yml, such as hotfix, still start images.yml directly.
 */
const listAllRuns = (): Run[] =>
	["release-images.yml", "images.yml"].flatMap((workflow) =>
		listRuns(workflow),
	);

/** The job that hands the images over; it runs only when all were built. */
const RELEASE_JOB = "trigger-infra-update";

interface Release {
	commit: string;
	at: string;
}

/**
 * The latest run that handed its images over. Its result does not tell: one
 * that skipped is successful too, and one that is being repeated may have
 * released before. Runs that ended after `at` still have to be looked at.
 */
function findRelease(runs: Run[]): Release | undefined {
	const latestFirst = runs.toSorted((a, b) =>
		b.updated_at.localeCompare(a.updated_at),
	);
	for (const run of latestFirst) {
		const { jobs, total_count: count } = github<{
			jobs: Job[];
			total_count: number;
		}>(`runs/${run.id}/jobs?filter=all&per_page=100`);
		if (count > jobs.length) {
			throw new Error(`run ${run.id} has more than ${jobs.length} jobs`);
		}
		const at = jobs
			.filter((job) => job.name.endsWith(RELEASE_JOB))
			.filter((job) => job.conclusion === "success")
			.map((job) => job.completed_at ?? "")
			.sort()
			.at(-1);
		if (at) {
			return { commit: run.head_sha, at };
		}
	}
	return undefined;
}

function isPartOfHistory(commit: string): boolean {
	try {
		git("merge-base", "--is-ancestor", commit, "HEAD");
		return true;
	} catch {
		return false;
	}
}

/** Why the push needs a build, or nothing if no image needs it. */
function findReasonToBuild(): string | undefined {
	const runs = listAllRuns();
	const release = findRelease(runs);
	if (!release) {
		return "no released commit was found";
	}
	const { commit, at } = release;
	if (!isPartOfHistory(commit)) {
		return `the released commit ${commit} is not part of this history`;
	}
	if (needsImages(touchedFiles(commit, "HEAD")) || hasOtherImages(commit)) {
		return `images need what changed since ${commit}`;
	}
	// These may still release their images or, as a published release or a
	// failed run does, have tagged some of them as the latest.
	const other = runs.find(
		(run) =>
			(run.status !== "completed" || run.updated_at > at) &&
			hasOtherImages(run.head_sha),
	);
	return other && `run ${other.id} is about other images: ${other.head_sha}`;
}

/** Whether the push needs a build, and why. */
function decide(): [build: boolean, reason: string] {
	const reason = findReasonToBuild();
	if (!reason) {
		return [false, "all images are the same as in the last release"];
	}
	// Checked last. The newer push contains this one and compares with the same
	// released commit, so it builds this change too. Without this, the older
	// push could enter the queue after the newer one and take its place.
	const number = Number(process.env.GITHUB_RUN_NUMBER);
	const newer = listRuns("release-images.yml", "&branch=main&event=push").find(
		(run) =>
			run.run_number > number &&
			(run.status !== "completed" || run.conclusion === "success"),
	);
	return newer
		? [false, `the newer push ${newer.head_sha} takes care of this change`]
		: [true, reason];
}

/**
 * Whether what main does not have yet needs the image tests. In the merge queue
 * that includes the changes queued before this one.
 */
function decideTest(): [run: boolean, reason: string] {
	const paths = git(
		"diff",
		"-z",
		"--no-renames",
		"--name-only",
		"origin/main...HEAD",
	);
	return needsImageTests(paths)
		? [true, "Docker files or dependencies changed"]
		: [false, "no Docker file and no dependency changed"];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [command, count = "100", revision = "origin/main"] =
		process.argv.slice(2);
	if (command === "decide") {
		let [build, reason] = [true, ""];
		try {
			[build, reason] = decide();
		} catch (error) {
			reason = `the decision failed: ${String(error)}`;
		}
		console.error(`${build ? "Build" : "Skip"}: ${reason}`);
		console.log(`build=${build}`);
	} else if (command === "test") {
		let [run, reason] = [true, ""];
		try {
			[run, reason] = decideTest();
		} catch (error) {
			reason = `the decision failed: ${String(error)}`;
		}
		console.error(`${run ? "Test" : "Skip"}: ${reason}`);
		console.log(`run=${run}`);
	} else if (command === "history") {
		const format = ["--first-parent", `--max-count=${count}`];
		const merges = git("log", "-z", ...format, "--format=%h %s", revision);
		const skipped = merges.filter((merge) => {
			const commit = merge.split(" ", 1)[0]!;
			const paths = touchedFiles(`${commit}^1`, commit);
			if (needsImages(paths)) {
				return false;
			}
			console.log([merge, ...paths].join("\n  "));
			return true;
		});
		console.log(
			`${skipped.length} of ${merges.length} merges need no new images`,
		);
	} else {
		throw new Error(
			"Usage: image-paths.mts decide | test | history [count] [revision]",
		);
	}
}
