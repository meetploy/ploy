import { exec } from "child_process";
import { access, readFile, writeFile } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import { logger } from "@ploy/logger";

const execAsync = promisify(exec);

const DEFAULT_PNPM_VERSION = "10.14.0";

/**
 * Parses the pnpm version from the packageManager field in package.json.
 * The packageManager field format is: "pnpm@version" or "pnpm@version+sha..."
 *
 * @param packageManagerValue - The value of the packageManager field
 * @returns The version string if it's pnpm, null otherwise
 */
function parsePnpmVersion(packageManagerValue: string): string | null {
	if (!packageManagerValue.startsWith("pnpm@")) {
		return null;
	}

	// Extract version: "pnpm@10.14.0" or "pnpm@10.14.0+sha256.abc..."
	const versionPart = packageManagerValue.slice(5); // Remove "pnpm@"
	const version = versionPart.split("+")[0]; // Remove any +sha... suffix

	return version || null;
}

/**
 * Ensures a .tool-versions file exists in the project directory with a pnpm version.
 * If .tool-versions already exists, it is not modified.
 * If packageManager is defined in package.json and specifies pnpm, that version is used.
 * Otherwise, the default version (10.14.0) is used.
 *
 * @param projectDir - The directory to check/create .tool-versions in
 * @returns Whether a new .tool-versions file was created
 */
export async function setDefaultToolVersion(
	projectDir: string,
): Promise<boolean> {
	const toolVersionsPath = join(projectDir, ".tool-versions");

	// Check if .tool-versions already exists
	try {
		await access(toolVersionsPath);
		logger.debug(".tool-versions already exists", { path: toolVersionsPath });
		return false;
	} catch {
		// File doesn't exist, continue to create it
	}

	// Try to read packageManager from package.json
	let pnpmVersion = DEFAULT_PNPM_VERSION;
	const packageJsonPath = join(projectDir, "package.json");

	try {
		const packageJsonContent = await readFile(packageJsonPath, "utf-8");
		const packageJson = JSON.parse(packageJsonContent) as {
			packageManager?: string;
		};

		if (packageJson.packageManager) {
			const parsedVersion = parsePnpmVersion(packageJson.packageManager);
			if (parsedVersion) {
				pnpmVersion = parsedVersion;
				logger.info("Using pnpm version from packageManager field", {
					version: pnpmVersion,
					packageManager: packageJson.packageManager,
				});
			}
		}
	} catch {
		logger.debug("Could not read package.json for packageManager field", {
			path: packageJsonPath,
		});
	}

	// Create .tool-versions with pnpm version
	const toolVersionsContent = `pnpm ${pnpmVersion}\n`;

	try {
		await writeFile(toolVersionsPath, toolVersionsContent, "utf-8");
	} catch (error) {
		logger.error("Failed to create .tool-versions file", {
			path: toolVersionsPath,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new Error(
			`Failed to create .tool-versions file: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	// Verify the file was created by reading it back
	try {
		const verifyContent = await readFile(toolVersionsPath, "utf-8");
		if (verifyContent.trim() !== toolVersionsContent.trim()) {
			throw new Error(
				`File content mismatch. Expected: "${toolVersionsContent.trim()}", Got: "${verifyContent.trim()}"`,
			);
		}
		logger.info("Created and verified .tool-versions file", {
			path: toolVersionsPath,
			version: pnpmVersion,
		});
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.includes("File content mismatch")
		) {
			throw error;
		}
		logger.error("Failed to verify .tool-versions file creation", {
			path: toolVersionsPath,
			error: error instanceof Error ? error.message : String(error),
		});
		throw new Error(
			`Failed to verify .tool-versions file: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	// Run asdf install to ensure the version is available
	try {
		await execAsync("asdf install", { cwd: projectDir });
		logger.info("Successfully ran asdf install", {
			path: projectDir,
			version: pnpmVersion,
		});
	} catch (error) {
		// Log a warning but don't fail - the version might already be installed globally
		logger.warn(
			"Failed to run asdf install (version may already be available)",
			{
				path: projectDir,
				error: error instanceof Error ? error.message : String(error),
			},
		);
	}

	return true;
}
