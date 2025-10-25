import { spawn } from "child_process";

import { db, DeploymentLogLevel, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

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

	return await new Promise((resolve, reject) => {
		const [cmd, ...args] = Array.isArray(command)
			? command
			: command.split(" ");
		const child = spawn(cmd, args, {
			cwd,
			env: { ...process.env, ...env },
			shell: false,
		});

		let stdout = "";
		let stderr = "";

		child.stdout?.on("data", (data: Buffer) => {
			const text = data.toString();
			stdout += text;
			process.stdout.write(text);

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
			process.stderr.write(text);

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
			resolve({
				stdout,
				stderr,
				exitCode: code || 0,
			});
		});

		child.on("error", (error) => {
			if (deploymentId) {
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
