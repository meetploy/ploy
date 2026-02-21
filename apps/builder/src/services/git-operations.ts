import { access, rm } from "fs/promises";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { BuildLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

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

	const authenticatedUrl = cloneUrl.replace(
		"https://",
		`https://x-access-token:${token}@`,
	);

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

		// Update remote URL with fresh token to handle token expiration
		const setUrlResult = await execStream(
			["git", "remote", "set-url", "origin", authenticatedUrl],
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
			["git", "clone", "--branch", branch, authenticatedUrl, destDir],
			{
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
