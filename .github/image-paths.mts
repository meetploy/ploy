import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Decides for release-images.yml whether a push to main needs new images.
 *
 *     node .github/image-paths.mts decide
 *     node .github/image-paths.mts history [number of merges] [revision]
 *
 * `history` lists the merges that would have needed none.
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

export const isSkipped = (path: string): boolean =>
	expressions.some((expression) => expression.test(path));

/** A push without any file, such as an empty commit, asks for a build. */
export const needsImages = (paths: string[]): boolean =>
	paths.length === 0 || paths.some((path) => !isSkipped(path));

function git(...args: string[]): string[] {
	return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1e8 })
		.split("\0")
		.filter(Boolean);
}

export const trackedFiles = (): string[] => git("ls-files", "-z");

/**
 * Every path a commit after `from` touched. Comparing only the two ends would
 * miss a change that is being built right now and was reverted since.
 */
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

interface Run {
	id: number;
	run_number: number;
	head_sha: string;
	status: string;
	conclusion: string | null;
	run_started_at: string;
}

interface Job {
	name: string;
	conclusion: string | null;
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

/** The latest pushes to main, newest first. */
const listRuns = (): Run[] =>
	github<{ workflow_runs: Run[] }>(
		"workflows/release-images.yml/runs?branch=main&event=push&per_page=100",
	).workflow_runs;

/** The job that hands the images over; it runs only when all were built. */
const RELEASE_JOB = "trigger-infra-update";

/**
 * The commit whose images were released last. A run that decided to skip also
 * counts as successful, so its jobs have to tell.
 */
function findReleasedCommit(runs: Run[]): string | undefined {
	return runs
		.filter((run) => run.conclusion === "success")
		.sort((a, b) => b.run_started_at.localeCompare(a.run_started_at))
		.find((run) =>
			github<{ jobs: Job[] }>(`runs/${run.id}/jobs?per_page=100`).jobs.some(
				(job) => job.name.endsWith(RELEASE_JOB) && job.conclusion === "success",
			),
		)?.head_sha;
}

function isPartOfHistory(commit: string): boolean {
	try {
		git("merge-base", "--is-ancestor", commit, "HEAD");
		return true;
	} catch {
		return false;
	}
}

/** Whether the push needs a build, and why. */
function decide(): [build: boolean, reason: string] {
	const released = findReleasedCommit(listRuns());
	let reason = "no released commit was found";
	if (released && !isPartOfHistory(released)) {
		reason = `the released commit ${released} is not part of this history`;
	} else if (released) {
		if (!needsImages(touchedFiles(released, "HEAD"))) {
			return [false, `no image needs what changed since ${released}`];
		}
		reason = `images need what changed since ${released}`;
	}
	// Checked last. The newer push contains this one and compares with the same
	// released commit, so it builds this change too. Without this, the older
	// push could enter the queue after the newer one and take its place.
	const number = Number(process.env.GITHUB_RUN_NUMBER);
	const newer = listRuns().find(
		(run) =>
			run.run_number > number &&
			(run.status !== "completed" || run.conclusion === "success"),
	);
	return newer
		? [false, `the newer push ${newer.head_sha} takes care of this change`]
		: [true, reason];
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
			"Usage: image-paths.mts decide | history [count] [revision]",
		);
	}
}
