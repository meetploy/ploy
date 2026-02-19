import { exec } from "child_process";
import { access, readFile, writeFile } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import { logger } from "@meetploy/logger";

const execAsync = promisify(exec);

const DEFAULT_VERSIONS: Record<string, string> = {
	pnpm: "10.14.0",
	npm: "10.9.2",
	yarn: "1.22.22",
};

const SUPPORTED_PACKAGE_MANAGERS = ["pnpm", "npm", "yarn"] as const;
type SupportedPackageManager = (typeof SUPPORTED_PACKAGE_MANAGERS)[number];

interface ParsedPackageManager {
	name: SupportedPackageManager;
	version: string;
}

/**
 * Parses the package manager name and version from the packageManager field in package.json.
 * The packageManager field format is: "<name>@version" or "<name>@version+sha..."
 *
 * @param packageManagerValue - The value of the packageManager field
 * @returns The parsed package manager name and version, or null if not supported
 */
function parsePackageManager(
	packageManagerValue: string,
): ParsedPackageManager | null {
	for (const pm of SUPPORTED_PACKAGE_MANAGERS) {
		if (packageManagerValue.startsWith(`${pm}@`)) {
			// Extract version: "pnpm@10.14.0" or "pnpm@10.14.0+sha256.abc..."
			const versionPart = packageManagerValue.slice(pm.length + 1); // Remove "<pm>@"
			const version = versionPart.split("+")[0]; // Remove any +sha... suffix

			if (version) {
				return { name: pm, version };
			}
		}
	}

	return null;
}

/**
 * Checks if asdf is available on the system.
 */
async function isAsdfAvailable(): Promise<boolean> {
	try {
		await execAsync("asdf --version");
		return true;
	} catch {
		return false;
	}
}

/**
 * Ensures a .tool-versions file exists in the project directory with a package manager version.
 * If .tool-versions already exists, it is not modified.
 * If packageManager is defined in package.json, that package manager and version is used.
 * Otherwise, pnpm with the default version is used.
 * Runs `asdf install` only if a .tool-versions file exists and asdf is available.
 *
 * @param projectDir - The directory to check/create .tool-versions in
 * @returns Whether a new .tool-versions file was created
 */
export async function setDefaultToolVersion(
	projectDir: string,
): Promise<boolean> {
	const toolVersionsPath = join(projectDir, ".tool-versions");

	// Check if .tool-versions already exists
	let toolVersionsExists = false;
	try {
		await access(toolVersionsPath);
		toolVersionsExists = true;
		logger.debug(".tool-versions already exists", { path: toolVersionsPath });
	} catch {
		// File doesn't exist, continue to create it
	}

	// If .tool-versions exists, run asdf install and return
	if (toolVersionsExists) {
		const hasAsdf = await isAsdfAvailable();
		if (hasAsdf) {
			try {
				await execAsync("asdf install", { cwd: projectDir });
				logger.info(
					"Successfully ran asdf install for existing .tool-versions",
					{
						path: projectDir,
					},
				);
			} catch (error) {
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				logger.error("Failed to run asdf install for existing .tool-versions", {
					path: projectDir,
					error: errorMessage,
				});
				throw new Error(
					`Failed to install tool versions from .tool-versions: ${errorMessage}. ` +
						`Please check that the versions specified in your .tool-versions file are valid.`,
				);
			}
		} else {
			logger.debug("asdf not available, skipping asdf install", {
				path: projectDir,
			});
		}
		return false;
	}

	// Try to read packageManager from package.json
	let packageManagerName: SupportedPackageManager = "pnpm";
	let packageManagerVersion = DEFAULT_VERSIONS.pnpm;
	const packageJsonPath = join(projectDir, "package.json");

	try {
		const packageJsonContent = await readFile(packageJsonPath, "utf-8");
		const packageJson = JSON.parse(packageJsonContent) as {
			packageManager?: string;
		};

		if (packageJson.packageManager) {
			const parsed = parsePackageManager(packageJson.packageManager);
			if (parsed) {
				packageManagerName = parsed.name;
				packageManagerVersion = parsed.version;
				logger.info("Using package manager from packageManager field", {
					name: packageManagerName,
					version: packageManagerVersion,
					packageManager: packageJson.packageManager,
				});
			}
		}
	} catch {
		logger.debug("Could not read package.json for packageManager field", {
			path: packageJsonPath,
		});
	}

	// Create .tool-versions with package manager version
	const toolVersionsContent = `${packageManagerName} ${packageManagerVersion}\n`;
	await writeFile(toolVersionsPath, toolVersionsContent, "utf-8");

	logger.info("Created .tool-versions with package manager version", {
		path: toolVersionsPath,
		name: packageManagerName,
		version: packageManagerVersion,
	});

	// Run asdf install if asdf is available
	const hasAsdf = await isAsdfAvailable();
	if (hasAsdf) {
		try {
			await execAsync("asdf install", { cwd: projectDir });
			logger.info("Successfully ran asdf install", {
				path: projectDir,
				name: packageManagerName,
				version: packageManagerVersion,
			});
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			logger.error("Failed to run asdf install", {
				path: projectDir,
				name: packageManagerName,
				version: packageManagerVersion,
				error: errorMessage,
			});
			throw new Error(
				`Failed to install ${packageManagerName}@${packageManagerVersion}: ${errorMessage}. ` +
					`Please check that the version specified in your package.json packageManager field is valid.`,
			);
		}
	} else {
		logger.debug(
			"asdf not available, skipping asdf install after creating .tool-versions",
			{
				path: projectDir,
			},
		);
	}

	return true;
}
