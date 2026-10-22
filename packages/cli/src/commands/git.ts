/* eslint-disable no-console */
/**
 * `ploy git` — work with a project's Ploy Git repository.
 */

import { Command, Option } from "commander";

import { ApiClientError } from "@/lib/api-client.js";
import { hasRemote, runGit } from "@/lib/git.js";
import {
	mintRemoteUrl,
	resolvePloyGitTarget,
	resolveProjectId,
} from "@/lib/project-ref.js";

import {
	DEFAULT_REMOTE_URL_TTL_SECONDS,
	maskGitRemoteUrl,
	parseTtl,
	PLOY_REMOTE_NAME,
	redactUrlCredentials,
} from "@meetploy/shared";

export interface GitRemoteOptions {
	project?: string;
	ttl?: string;
	add?: boolean;
	setUrl?: boolean;
	name: string;
	readOnly?: boolean;
	json?: boolean;
}

export function parseTtlOption(
	value: string | undefined,
	fallback = DEFAULT_REMOTE_URL_TTL_SECONDS,
): number {
	if (!value) {
		return fallback;
	}
	const seconds = parseTtl(value);
	if (!seconds) {
		throw new ApiClientError(
			`Invalid --ttl '${value}'. Use a duration like 1h, 24h or 30d.`,
			400,
		);
	}
	return seconds;
}

function fail(error: unknown): never {
	if (error instanceof ApiClientError || error instanceof Error) {
		console.error(`Error: ${redactUrlCredentials(error.message)}`);
		process.exit(1);
	}
	throw error;
}

export async function gitRemote(options: GitRemoteOptions): Promise<void> {
	try {
		const projectId = await resolveProjectId(options.project);
		const target = await resolvePloyGitTarget(projectId);
		const minted = await mintRemoteUrl(target.repositoryId, {
			ttlSeconds: parseTtlOption(options.ttl),
			readOnly: options.readOnly,
		});

		if (options.add || options.setUrl) {
			const exists = await hasRemote(options.name);
			const args =
				exists || options.setUrl
					? ["remote", "set-url", options.name, minted.remoteUrl]
					: ["remote", "add", options.name, minted.remoteUrl];
			const result = await runGit(args);
			if (result.code !== 0) {
				throw new Error(redactUrlCredentials(result.stderr.trim()));
			}
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{
						projectId,
						repositoryId: target.repositoryId,
						remoteUrl: minted.remoteUrl,
						expiresAt: minted.expiresAt,
					},
					null,
					2,
				),
			);
			return;
		}

		console.log("");
		console.log(`  Repository:  ${target.repositoryName}`);
		console.log(`  Remote URL:  ${maskGitRemoteUrl(minted.remoteUrl)}`);
		console.log(`  Expires:     ${minted.expiresAt}`);
		console.log("");
		if (options.add || options.setUrl) {
			console.log(`  Remote '${options.name}' now points at the repository.`);
			console.log(
				`  Push with: git push -u ${options.name} ${target.defaultBranch}`,
			);
		} else {
			console.log("  The full URL contains a credential and is hidden. Use");
			console.log(
				`  --add to configure the '${options.name}' remote, or --json`,
			);
			console.log("  to print it.");
		}
		console.log("");
	} catch (error) {
		fail(error);
	}
}

export function createGitCommand(): Command {
	const git = new Command("git").description(
		"Work with your project's Ploy Git repository",
	);

	git
		.command("remote")
		.description("Mint a short-lived git remote URL for the project")
		.option(
			"--project <id>",
			"Project ID (default: PLOY_PROJECT_ID or ploy.yaml)",
		)
		.option(
			"--ttl <duration>",
			"How long the URL stays valid (e.g. 1h, 24h, 30d)",
		)
		.addOption(
			new Option("--add", "Add or update the git remote").conflicts("setUrl"),
		)
		.option("--set-url", "Update an existing git remote")
		.option("--name <remote>", "Git remote name", PLOY_REMOTE_NAME)
		.option("--read-only", "Mint a URL that can only fetch")
		.option("--json", "Print the full URL as JSON (contains a credential)")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy git remote --add",
				"  ploy git remote --project proj123 --ttl 24h --add",
				"  ploy git remote --read-only --json",
			].join("\n"),
		)
		.action(async (options: GitRemoteOptions) => {
			await gitRemote(options);
		});

	return git;
}
