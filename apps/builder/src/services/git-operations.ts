import { access, mkdtemp, rename, rm } from "fs/promises";
import { dirname, join } from "node:path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

/** A bare token (GitHub style, `x-access-token` user) or explicit credentials. */
export type GitAuth = string | { username: string; token: string };

export function gitBasicCredentials(auth: GitAuth): string {
	const credentials =
		typeof auth === "string"
			? `x-access-token:${auth}`
			: `${auth.username}:${auth.token}`;
	return Buffer.from(credentials).toString("base64");
}

/**
 * Git config passed through the environment so the token authenticates this one
 * command without being written to .git/config, where later build steps (or a
 * dependency's install script) in this reused directory could read it. The
 * scheme must be spelled "Basic": Ploy Git rejects the lowercase form.
 */
export function gitAuthEnv(
	cloneUrl: string,
	token: GitAuth,
): Record<string, string> {
	const basic = gitBasicCredentials(token);
	return {
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `http.${new URL(cloneUrl).origin}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: Basic ${basic}`,
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
}

export async function cloneOrUpdateRepository(
	cloneUrl: string,
	token: GitAuth,
	destDir: string,
	branch: string,
	commitSha: string,
	deploymentId?: string,
	isolateMetadata = false,
): Promise<void> {
	// Validate commitSha format (40-character hex string)
	if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
		throw new Error(`Invalid commit SHA format: ${commitSha}`);
	}

	const authEnv = gitAuthEnv(cloneUrl, token);
	if (isolateMetadata) {
		// Warm build output is untrusted, including Git hooks and configuration.
		// Keep dependency caches but replace Git metadata before authenticating.
		const staging = await mkdtemp(join(dirname(destDir), ".ploy-git-"));
		try {
			const cloned = await execStream(
				["git", "clone", "--no-checkout", cloneUrl, staging],
				{
					env: authEnv,
					deploymentId,
					command: "git clone",
				},
			);
			if (cloned.exitCode !== 0) {
				throw new Error(`Failed to clone repository: ${String(cloned.stderr)}`);
			}
			await rm(join(destDir, ".git"), { recursive: true, force: true });
			await rename(join(staging, ".git"), join(destDir, ".git"));
		} finally {
			await rm(staging, { recursive: true, force: true });
		}
	}

	// Check if directory already exists and is a valid git repository
	let dirExists = false;
	try {
		await access(destDir);
		// Verify it's actually a git repository by checking for .git directory
		const gitDirResult = await execStream(
			["git", "rev-parse", "--is-inside-work-tree"],
			{
				cwd: destDir,
			},
		);
		if (gitDirResult.exitCode === 0) {
			dirExists = true;
			logger.info("Repository directory already exists, fetching latest data", {
				destDir,
			});
		} else {
			// Directory exists but is not a valid git repository, remove it and re-clone
			logger.warn(
				"Directory exists but is not a valid git repository, removing and re-cloning",
				{ destDir },
			);
			await rm(destDir, { recursive: true, force: true });
		}
	} catch {
		// Directory doesn't exist, will clone
		logger.info("Repository directory does not exist, will clone", { destDir });
	}

	const startTime = Date.now();

	if (dirExists) {
		// Directory exists, fetch latest data
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Fetching latest data (commit: ${commitSha.substring(0, 7)})...`,
			);
		}

		// Reset the remote to the plain URL, scrubbing any token an older build
		// persisted into .git/config.
		const setUrlResult = await execStream(
			["git", "remote", "set-url", "origin", cloneUrl],
			{
				cwd: destDir,
			},
		);

		if (setUrlResult.exitCode !== 0) {
			throw new Error(
				`Failed to update remote URL: ${String(setUrlResult.stderr)}`,
			);
		}

		const fetchResult = await execStream(["git", "fetch", "origin"], {
			cwd: destDir,
			env: authEnv,
			deploymentId,
			command: "git fetch",
		});

		if (fetchResult.exitCode !== 0) {
			throw new Error(
				`Failed to fetch repository: ${String(fetchResult.stderr)}`,
			);
		}

		const duration = Date.now() - startTime;
		logger.info("Repository fetched successfully");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Repository fetched in ${String(duration)}ms`,
				"git fetch",
			);
		}
	} else {
		// Directory doesn't exist, clone it
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Cloning repository (branch: ${branch}, commit: ${commitSha.substring(0, 7)})...`,
			);
		}

		const cloneResult = await execStream(
			["git", "clone", "--no-checkout", cloneUrl, destDir],
			{
				env: authEnv,
				deploymentId,
				command: "git clone",
			},
		);

		if (cloneResult.exitCode !== 0) {
			throw new Error(
				`Failed to clone repository: ${String(cloneResult.stderr)}`,
			);
		}

		const duration = Date.now() - startTime;
		logger.info("Repository cloned successfully");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Repository cloned in ${String(duration)}ms`,
				"git clone",
			);
		}
	}

	// Discard local changes before checkout to avoid conflicts
	if (dirExists) {
		if (await isUnbornHead(destDir)) {
			// The remote's default branch has no commits yet, e.g. a Ploy Git
			// repository that so far only has a preview branch. There is nothing
			// to reset to; `git clean` below still runs.
			logger.info("HEAD is unborn, skipping reset before checkout", {
				destDir,
			});
		} else {
			const resetBeforeCheckoutResult = await execStream(
				["git", "reset", "--hard", "HEAD"],
				{
					cwd: destDir,
				},
			);

			if (resetBeforeCheckoutResult.exitCode !== 0) {
				throw new Error(
					`Failed to reset local changes: ${String(resetBeforeCheckoutResult.stderr)}`,
				);
			}
		}

		const cleanBeforeCheckoutResult = await execStream(
			["git", "clean", "-fd"],
			{
				cwd: destDir,
			},
		);

		if (cleanBeforeCheckoutResult.exitCode !== 0) {
			throw new Error(
				`Failed to clean untracked files: ${String(cleanBeforeCheckoutResult.stderr)}`,
			);
		}

		logger.info("Discarded local changes before checkout");
	}

	// Checkout the specific commit
	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Checking out commit ${commitSha.substring(0, 7)}...`,
		);
	}

	const checkoutResult = await execStream(["git", "checkout", commitSha], {
		cwd: destDir,
		deploymentId,
		command: "git checkout",
	});

	if (checkoutResult.exitCode !== 0) {
		throw new Error(
			`Failed to checkout commit: ${String(checkoutResult.stderr)}`,
		);
	}

	logger.info("Checked out commit successfully", { commitSha });

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Checked out commit ${commitSha.substring(0, 7)}`,
			"git checkout",
		);
	}

	const resetResult = await execStream(["git", "reset", "--hard", commitSha], {
		cwd: destDir,
		deploymentId,
		command: "git reset",
	});

	if (resetResult.exitCode !== 0) {
		throw new Error(
			`Failed to reset repository: ${String(resetResult.stderr)}`,
		);
	}

	logger.info("Reset repository to clean state", { commitSha });

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Reset repository to clean state",
			"git reset",
		);
	}

	const cleanResult = await execStream(["git", "clean", "-fd"], {
		cwd: destDir,
		deploymentId,
		command: "git clean",
	});

	if (cleanResult.exitCode !== 0) {
		throw new Error(
			`Failed to clean repository: ${String(cleanResult.stderr)}`,
		);
	}

	logger.info("Cleaned untracked files from repository");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Cleaned untracked files from repository",
			"git clean",
		);
	}
}
/**
 * True only for an unborn HEAD: a symbolic ref to a branch with no commits.
 * A detached or corrupt HEAD is not unborn, so its reset still fails loudly.
 */
export async function isUnbornHead(cwd: string): Promise<boolean> {
	const head = await execStream(
		["git", "rev-parse", "--verify", "--quiet", "HEAD"],
		{ cwd },
	);
	if (head.exitCode === 0) {
		return false;
	}
	const symbolic = await execStream(
		["git", "symbolic-ref", "--quiet", "HEAD"],
		{
			cwd,
		},
	);
	return symbolic.exitCode === 0;
}
