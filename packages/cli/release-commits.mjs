/**
 * semantic-release plugin for the CLI. The CLI bundles the emulator, the dev
 * dashboard, tools, shared, types and the project templates, so a change to
 * any of them ships in a new CLI release. semantic-release-monorepo only
 * counts commits under the package's own folder, which left those changes
 * unreleased until the CLI itself changed.
 */
import { execFileSync } from "node:child_process";

import { analyzeCommits as analyze } from "@semantic-release/commit-analyzer";
import { generateNotes as notes } from "@semantic-release/release-notes-generator";

function changedFiles(hash) {
	return execFileSync(
		"git",
		["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", hash],
		{ encoding: "utf8" },
	)
		.split("\n")
		.filter(Boolean);
}

function withBundledCommits(paths, context) {
	const commits = context.commits.filter((commit) =>
		changedFiles(commit.hash).some((file) =>
			paths.some((path) => file === path || file.startsWith(`${path}/`)),
		),
	);
	context.logger.log(
		"Found %s commits for the CLI and the code it bundles since last release",
		commits.length,
	);
	return { ...context, commits };
}

export async function analyzeCommits({ paths, ...config }, context) {
	return analyze(config, withBundledCommits(paths, context));
}

export async function generateNotes({ paths, ...config }, context) {
	return notes(config, withBundledCommits(paths, context));
}
