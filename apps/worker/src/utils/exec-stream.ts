import { spawn } from "child_process";

import { getIsShuttingDown } from "@/worker.js";

import { db, DeploymentLogLevel, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ChildProcess } from "child_process";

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

async function addLogEntry(
	deploymentId: string,
	level: DeploymentLogLevel,
	message: string,
	command?: string,
): Promise<void> {
	try {
		await db.insert(tables.deploymentLog).values({
			deploymentId,
			level,
			message,
			command,
		});
	} catch (error) {
		logger.error(
			"Failed to add log entry",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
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
					addLogEntry(
						deploymentId,
						DeploymentLogLevel.ERROR,
						line,
						commandName,
					);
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
