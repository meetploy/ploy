import { access, rm } from "fs/promises";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import {
	BuildLogLevel,
	getGitHubAppInstallationToken,
	getGitHubToken,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

/**
 * Token used to clone a repository for a build. Prefers a short-lived GitHub App
 * installation token narrowed to this one repository with read-only contents, so
 * code running in the build can't push or reach other repositories. Falls back
 * to the owner's OAuth token when the App can't mint one (e.g. not configured).
 */
export async function resolveCloneToken(repository: {
	id: string;
	userId: string;
}): Promise<string | null> {
	try {
		const appToken = await getGitHubAppInstallationToken(repository.id, {
			readOnly: true,
		});
		if (appToken) {
			return appToken;
		}
	} catch (error) {
		logger.warn("Could not mint a scoped clone token, using OAuth token", {
			repositoryId: repository.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return await getGitHubToken(repository.userId);
}

/**
 * Git config passed through the environment so the token authenticates this one
 * command without being written to .git/config, where later build steps (or a
 * dependency's install script) in this reused directory could read it.
 */
export function gitAuthEnv(
	cloneUrl: string,
	token: string,
): Record<string, string> {
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return {
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `http.${new URL(cloneUrl).origin}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
		GIT_TERMINAL_PROMPT: "0",
	};
}

export async function cloneOrUpdateRepository(
	cloneUrl: string,
	token: string,
	destDir: string,
	branch: string,
	commitSha: string,
	deploymentId?: string,
): Promise<void> {
	// Validate commitSha format (40-character hex string)
	if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
		throw new Error(`Invalid commit SHA format: ${commitSha}`);
	}

	const authEnv = gitAuthEnv(cloneUrl, token);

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
				`Cloning repository (commit: ${commitSha.substring(0, 7)})...`,
			);
		}

		const cloneResult = await execStream(
			["git", "clone", "--branch", branch, cloneUrl, destDir],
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
