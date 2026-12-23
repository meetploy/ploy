import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Tells which changes start the `images` workflow, by the `paths-ignore` list
 * the workflow itself uses. GitHub decides; this follows its documented rules
 * so the list can be tested, and lists what it would have skipped:
 *
 *     node .github/image-paths.mts [number of merges] [revision]
 */

const WORKFLOW = new URL("./workflows/images.yml", import.meta.url);

export function readSkippedPatterns(
	workflow = readFileSync(WORKFLOW, "utf8"),
): string[] {
	const lines = workflow.split("\n");
	const start = lines.findIndex((line) => line.trim() === "paths-ignore:");
	const patterns: string[] = [];
	for (const line of start < 0 ? [] : lines.slice(start + 1)) {
		const item = /^ {6}- "([^"]+)"$/.exec(line);
		if (item) {
			patterns.push(item[1]!);
		} else if (!/^ {6}#/.test(line)) {
			break;
		}
	}
	return patterns;
}

// GitHub's filter patterns, limited to `*` inside a name and `**/` for folders.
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

export function createSkipCheck(patterns: string[]) {
	const expressions = patterns.map(patternToRegExp);
	const isSkipped = (path: string) =>
		expressions.some((expression) => expression.test(path));
	return {
		isSkipped,
		/** GitHub runs the workflow if at least one path is not ignored. */
		startsBuild: (paths: string[]) => paths.some((path) => !isSkipped(path)),
	};
}

function git(args: string[], cwd?: string): string[] {
	return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1e8 })
		.split("\0")
		.filter(Boolean);
}

export const trackedFiles = () => git(["ls-files", "-z"]);

/** The paths of a push: GitHub compares its first and last commit directly. */
export const changedFiles = (before: string, after: string, cwd?: string) =>
	git(["diff", "--name-only", "--no-renames", "-z", before, after], cwd);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [count = "100", revision = "origin/main"] = process.argv.slice(2);
	const { startsBuild } = createSkipCheck(readSkippedPatterns());
	const format = ["--first-parent", `--max-count=${count}`, "--format=%h %s"];
	const merges = git(["log", "-z", ...format, revision]);
	let skipped = 0;
	for (const merge of merges) {
		const commit = merge.split(" ", 1)[0]!;
		const paths = changedFiles(`${commit}^1`, commit);
		if (!startsBuild(paths)) {
			skipped++;
			console.log([merge, ...paths].join("\n  "));
		}
	}
	console.log(`${skipped} of ${merges.length} merges would start no build`);
}
