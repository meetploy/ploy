import { exec } from "child_process";
import { promisify } from "util";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { addLogEntry } from "./add-log-entry.js";
import { getChildEnvironment } from "./exec-stream.js";

import type { ExecOptions } from "node:child_process";

const rawExec = promisify(exec);
const execAsync = (command: string, options: ExecOptions = {}) =>
	rawExec(command, {
		...options,
		env: getChildEnvironment(options.env),
		encoding: "utf8",
	});

interface ToolVersion {
	name: string;
	version: string | null;
}

async function getToolVersion(
	command: string,
	cwd?: string,
	versionFlag = "--version",
): Promise<string | null> {
	try {
		const { stdout } = await execAsync(`${command} ${versionFlag}`, { cwd });
		// Extract the first line and clean up the version string
		const firstLine = stdout.trim().split("\n")[0];
		// Remove common prefixes like "v" or tool names
		const version = firstLine.replace(/^v/, "").trim();
		return version;
	} catch {
		return null;
	}
}

async function getNodeVersion(cwd?: string): Promise<string | null> {
	const version = await getToolVersion("node", cwd);
	// node --version returns "v20.10.0", strip the "v"
	return version?.replace(/^v/, "") ?? null;
}

async function getNpmVersion(cwd?: string): Promise<string | null> {
	return await getToolVersion("npm", cwd);
}

async function getPnpmVersion(cwd?: string): Promise<string | null> {
	return await getToolVersion("pnpm", cwd);
}

async function getYarnVersion(cwd?: string): Promise<string | null> {
	return await getToolVersion("yarn", cwd);
}

async function getPythonVersion(cwd?: string): Promise<string | null> {
	// Try python3 first, then python
	const python3Version = await getToolVersion("python3", cwd);
	if (python3Version) {
		// Python outputs "Python 3.x.x", extract just the version
		return python3Version.replace(/^Python\s*/i, "");
	}

	const pythonVersion = await getToolVersion("python", cwd);
	if (pythonVersion) {
		return pythonVersion.replace(/^Python\s*/i, "");
	}

	return null;
}

/**
 * Logs the versions of common build tools (node, npm, pnpm, yarn, python).
 * This helps with debugging build issues by showing which tool versions are available.
 *
 * @param deploymentId - Optional deployment ID to log to deployment logs
 * @param cwd - Directory to resolve versions in, so asdf-shimmed tools report
 *   the versions pinned by the project's .tool-versions (the ones the build
 *   actually uses) rather than the builder's global defaults.
 */
export async function logBuildToolVersions(
	deploymentId?: string,
	cwd?: string,
): Promise<void> {
	const toolVersions: ToolVersion[] = await Promise.all([
		getNodeVersion(cwd).then((version) => ({ name: "node", version })),
		getNpmVersion(cwd).then((version) => ({ name: "npm", version })),
		getPnpmVersion(cwd).then((version) => ({ name: "pnpm", version })),
		getYarnVersion(cwd).then((version) => ({ name: "yarn", version })),
		getPythonVersion(cwd).then((version) => ({ name: "python", version })),
	]);

	// Format versions for logging
	const versionStrings = toolVersions
		.filter((tool) => tool.version !== null)
		.map((tool) => `${tool.name}@${tool.version}`);

	const versionMessage = `Build tools: ${versionStrings.join(", ")}`;

	// Log to system logger
	logger.info("Build tool versions", {
		tools: Object.fromEntries(
			toolVersions.map((tool) => [tool.name, tool.version]),
		),
	});

	// Log to deployment logs if deploymentId is provided
	if (deploymentId) {
		await addLogEntry(deploymentId, BuildLogLevel.INFO, versionMessage);
	}
}
