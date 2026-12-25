/* eslint-disable no-console */
/**
 * `ploy push` — push the current branch to the project's Ploy Git repository
 * with a freshly minted URL. Nothing is written to the git config.
 */

import { Command } from "commander";

import { ApiClientError } from "@/lib/api-client.js";
import { getCurrentBranch, runGit } from "@/lib/git.js";
import {
	mintRemoteUrl,
	resolvePloyGitTarget,
	resolveProjectId,
} from "@/lib/project-ref.js";

import { redactUrlCredentials } from "@meetploy/shared";

import { parseTtlOption } from "./git.js";

export interface PushOptions {
	project?: string;
	ttl?: string;
	remoteBranch?: string;
	force?: boolean;
}

const PUSH_TTL_SECONDS = 60 * 60;

export async function push(
	ref: string | undefined,
	options: PushOptions,
): Promise<void> {
	try {
		const projectId = await resolveProjectId(options.project);
		const target = await resolvePloyGitTarget(projectId);
		const localRef = ref ?? (await getCurrentBranch());
		if (!localRef) {
			throw new ApiClientError(
				"Could not determine the current branch. Pass the branch to push, e.g. 'ploy push main'.",
				400,
			);
		}
		const remoteBranch =
			options.remoteBranch ?? localRef.replace(/^refs\/heads\//, "");
		const minted = await mintRemoteUrl(target.repositoryId, {
			ttlSeconds: parseTtlOption(options.ttl, PUSH_TTL_SECONDS),
		});

		console.log(
			`Pushing ${localRef} to ${target.repositoryName} (${remoteBranch})…`,
		);
		const result = await runGit(
			[
				"push",
				...(options.force ? ["--force-with-lease"] : []),
				minted.remoteUrl,
				`${localRef}:refs/heads/${remoteBranch}`,
			],
			{ inherit: true },
		);
		const stderr = redactUrlCredentials(result.stderr.trim());
		if (stderr) {
			console.error(stderr);
		}
		if (result.code !== 0) {
			process.exit(result.code);
		}
		console.log("");
		console.log(
			remoteBranch === target.defaultBranch
				? "Pushed. A production deployment is starting."
				: "Pushed. A preview deployment is starting.",
		);
		if (remoteBranch !== target.defaultBranch && target.hasPrivatePreviews) {
			console.log(
				"The preview is private: it opens after signing in to Ploy as a member of the project's organization.",
			);
		}
		console.log(
			`Follow it with: ploy api deployment list --project ${projectId}`,
		);
	} catch (error) {
		if (error instanceof Error) {
			console.error(`Error: ${redactUrlCredentials(error.message)}`);
			process.exit(1);
		}
		throw error;
	}
}

export function createPushCommand(): Command {
	return new Command("push")
		.description("Push to the project's Ploy Git repository and deploy")
		.argument("[ref]", "Local branch or ref to push (default: current branch)")
		.option(
			"--project <id>",
			"Project ID (default: PLOY_PROJECT_ID or ploy.yaml)",
		)
		.option("--ttl <duration>", "Lifetime of the one-off push URL", "1h")
		.option("--remote-branch <name>", "Branch name in the Ploy Git repository")
		.option("--force", "Force-push (uses --force-with-lease)")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy push",
				"  ploy push main --project proj123",
				"  ploy push feature/login --remote-branch preview",
			].join("\n"),
		)
		.action(async (ref: string | undefined, options: PushOptions) => {
			await push(ref, options);
		});
}
