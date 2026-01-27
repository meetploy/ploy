/**
 * Git Utilities for Deploy Command
 *
 * Helper functions to interact with git repositories
 */

import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Check if a directory is a git repository
 */
export function isGitRepository(dir: string): boolean {
	return existsSync(join(dir, ".git"));
}

/**
 * Get the current git branch name
 */
export function getGitBranch(dir: string): string {
	try {
		return execSync("git rev-parse --abbrev-ref HEAD", {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
	} catch {
		return "main";
	}
}

/**
 * Get the current commit SHA
 */
export function getGitCommitSha(dir: string): string {
	try {
		return execSync("git rev-parse HEAD", {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
	} catch {
		return "";
	}
}

/**
 * Get the remote URL for origin (or another remote)
 */
export function getGitRemoteUrl(dir: string, remote = "origin"): string | null {
	try {
		const url = execSync(`git remote get-url ${remote}`, {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		return url || null;
	} catch {
		return null;
	}
}

/**
 * Parse a GitHub URL to extract owner and repo
 * Supports both HTTPS and SSH URLs
 */
export function parseGitHubUrl(
	url: string,
): { owner: string; repo: string } | null {
	// HTTPS: https://github.com/owner/repo.git or https://github.com/owner/repo
	const httpsMatch = url.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?$/i);
	if (httpsMatch) {
		return {
			owner: httpsMatch[1],
			repo: httpsMatch[2],
		};
	}

	// SSH: git@github.com:owner/repo.git
	const sshMatch = url.match(/git@github\.com:([^/]+)\/([^/.]+)(?:\.git)?$/i);
	if (sshMatch) {
		return {
			owner: sshMatch[1],
			repo: sshMatch[2],
		};
	}

	return null;
}

/**
 * Check if there are uncommitted changes
 */
export function hasUncommittedChanges(dir: string): boolean {
	try {
		const status = execSync("git status --porcelain", {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		return status.length > 0;
	} catch {
		return false;
	}
}

/**
 * Check if local branch is ahead of remote
 */
export function isAheadOfRemote(dir: string, branch: string): boolean {
	try {
		execSync("git fetch origin", {
			cwd: dir,
			stdio: ["pipe", "pipe", "pipe"],
		});

		const ahead = execSync(`git rev-list origin/${branch}..HEAD --count`, {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();

		return parseInt(ahead, 10) > 0;
	} catch {
		// If comparison fails (e.g., no remote branch), assume we might need to push
		return true;
	}
}

/**
 * Push to remote
 */
export function pushToRemote(
	dir: string,
	branch: string,
	remote = "origin",
): void {
	execSync(`git push ${remote} ${branch}`, {
		cwd: dir,
		stdio: "inherit",
	});
}

/**
 * Get list of remotes
 */
export function getGitRemotes(dir: string): string[] {
	try {
		const output = execSync("git remote", {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		return output ? output.split("\n") : [];
	} catch {
		return [];
	}
}

/**
 * Initialize a git repository
 */
export function initGitRepository(dir: string): void {
	execSync("git init", {
		cwd: dir,
		stdio: "inherit",
	});
}

/**
 * Add a remote to the git repository
 */
export function addGitRemote(dir: string, name: string, url: string): void {
	execSync(`git remote add ${name} ${url}`, {
		cwd: dir,
		stdio: "inherit",
	});
}

/**
 * Get the default branch name from remote
 */
export function getDefaultBranchFromRemote(
	dir: string,
	remote = "origin",
): string {
	try {
		const output = execSync(`git remote show ${remote}`, {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		});
		const match = output.match(/HEAD branch:\s*(\S+)/);
		return match ? match[1] : "main";
	} catch {
		return "main";
	}
}
