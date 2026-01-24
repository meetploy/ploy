import { spawn } from "child_process";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { getIsShuttingDown } from "@/worker.js";

import { DeploymentLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ChildProcess } from "child_process";

// Git outputs many informational messages to stderr that are not actual errors
// These patterns match git stderr messages that should be logged as INFO
const gitInfoPatterns = [
	// git fetch messages
	/^From https?:\/\//,
	/^From git@/,
	/^\s*[a-f0-9]+\.\.[a-f0-9]+\s+\S+\s*->\s*\S+/, // e.g. "f431fab..dcbac64 main -> origin/main"
	/^\s*\* \[new branch\]/,
	/^\s*\* \[new tag\]/,
	/^\s*\+ [a-f0-9]+\.\.\.[a-f0-9]+/, // force update
	// git checkout messages
	/^Previous HEAD position was/,
	/^HEAD is now at/,
	/^Switched to branch/,
	/^Switched to a new branch/,
	/^Already on/,
	/^Your branch is up to date/,
	/^Your branch is ahead of/,
	/^Your branch is behind/,
	// git clone/fetch progress
	/^Cloning into/,
	/^Updating files:/,
	/^remote: Counting objects:/,
	/^remote: Compressing objects:/,
	/^Receiving objects:/,
	/^Resolving deltas:/,
	/^Unpacking objects:/,
];

function getStderrLogLevel(
	message: string,
	commandName?: string,
): DeploymentLogLevel {
	// Only apply git-specific patterns to git commands
	if (commandName?.startsWith("git ")) {
		for (const pattern of gitInfoPatterns) {
			if (pattern.test(message)) {
				return DeploymentLogLevel.INFO;
			}
		}
	}
	return DeploymentLogLevel.ERROR;
}

interface ExecStreamOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	deploymentId?: string;
	command?: string;
}

interface ExecStreamResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	isShutdown?: boolean;
}

const activeProcesses = new Map<string, ChildProcess>();

export function killAllActiveProcesses(): void {
	logger.info("Killing all active processes", {
		count: activeProcesses.size,
	});

	for (const [deploymentId, process] of activeProcesses.entries()) {
		try {
			logger.info("Killing process for deployment", { deploymentId });
			process.kill("SIGTERM");
		} catch (error) {
			logger.error(
				"Failed to kill process",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	activeProcesses.clear();
}

export async function execStream(
	command: string | string[],
	options: ExecStreamOptions = {},
): Promise<ExecStreamResult> {
	const { cwd, env, deploymentId, command: commandName } = options;
	const isDevelopment = process.env.NODE_ENV !== "production";

	return await new Promise((resolve, reject) => {
		const [cmd, ...args] = Array.isArray(command)
			? command
			: command.split(" ");
		const child = spawn(cmd, args, {
			cwd,
			env: { ...process.env, ...env },
			shell: false,
		});

		if (deploymentId) {
			activeProcesses.set(deploymentId, child);
		}

		let stdout = "";
		let stderr = "";

		child.stdout?.on("data", (data: Buffer) => {
			const text = data.toString();
			stdout += text;

			if (isDevelopment) {
				process.stdout.write(text);
			}

			if (deploymentId) {
				const lines = text.split("\n").filter((line) => line.trim());
				for (const line of lines) {
					addLogEntry(deploymentId, DeploymentLogLevel.INFO, line, commandName);
				}
			}
		});

		child.stderr?.on("data", (data: Buffer) => {
			const text = data.toString();
			stderr += text;

			if (isDevelopment) {
				process.stderr.write(text);
			}

			if (deploymentId) {
				const lines = text.split("\n").filter((line) => line.trim());
				for (const line of lines) {
					const level = getStderrLogLevel(line, commandName);
					addLogEntry(deploymentId, level, line, commandName);
				}
			}
		});

		child.on("close", (code) => {
			if (deploymentId) {
				activeProcesses.delete(deploymentId);
			}

			const isRsyncShutdownError =
				(code === 19 || code === 20) &&
				(stderr.includes("SIGINT") ||
					stderr.includes("SIGTERM") ||
					stderr.includes("SIGHUP") ||
					stderr.includes("SIGUSR1"));

			const isShutdown = getIsShuttingDown() && isRsyncShutdownError;

			resolve({
				stdout,
				stderr,
				exitCode: code || 0,
				isShutdown,
			});
		});

		child.on("error", (error) => {
			if (deploymentId) {
				activeProcesses.delete(deploymentId);
				addLogEntry(
					deploymentId,
					DeploymentLogLevel.ERROR,
					`Command failed: ${error.message}`,
					commandName,
				);
			}
			reject(error);
		});
	});
}
