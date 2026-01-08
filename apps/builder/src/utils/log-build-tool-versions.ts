import { exec } from "child_process";
import { promisify } from "util";

import { DeploymentLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { addLogEntry } from "./add-log-entry.js";

const execAsync = promisify(exec);

interface ToolVersion {
	name: string;
	version: string | null;
}

async function getToolVersion(
	command: string,
	versionFlag = "--version",
): Promise<string | null> {
	try {
		const { stdout } = await execAsync(`${command} ${versionFlag}`);
		// Extract the first line and clean up the version string
		const firstLine = stdout.trim().split("\n")[0];
		// Remove common prefixes like "v" or tool names
		const version = firstLine.replace(/^v/, "").trim();
		return version;
	} catch {
		return null;
	}
}

async function getNodeVersion(): Promise<string | null> {
	const version = await getToolVersion("node");
	// node --version returns "v20.10.0", strip the "v"
	return version?.replace(/^v/, "") ?? null;
}

async function getNpmVersion(): Promise<string | null> {
	return await getToolVersion("npm");
}

async function getPnpmVersion(): Promise<string | null> {
	return await getToolVersion("pnpm");
}

async function getYarnVersion(): Promise<string | null> {
	return await getToolVersion("yarn");
}

async function getPythonVersion(): Promise<string | null> {
	// Try python3 first, then python
	const python3Version = await getToolVersion("python3");
	if (python3Version) {
		// Python outputs "Python 3.x.x", extract just the version
		return python3Version.replace(/^Python\s*/i, "");
	}

	const pythonVersion = await getToolVersion("python");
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
 */
export async function logBuildToolVersions(
	deploymentId?: string,
): Promise<void> {
	const toolVersions: ToolVersion[] = await Promise.all([
		getNodeVersion().then((version) => ({ name: "node", version })),
		getNpmVersion().then((version) => ({ name: "npm", version })),
		getPnpmVersion().then((version) => ({ name: "pnpm", version })),
		getYarnVersion().then((version) => ({ name: "yarn", version })),
		getPythonVersion().then((version) => ({ name: "python", version })),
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
		await addLogEntry(deploymentId, DeploymentLogLevel.INFO, versionMessage);
	}
}
