import { access, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

function hasPackageDependency(
	packageJsonContent: string,
	packageName: string,
): boolean {
	try {
		const packageJson = JSON.parse(packageJsonContent) as Record<
			string,
			unknown
		>;
		const dependencies = {
			...((packageJson.dependencies ?? {}) as Record<string, string>),
			...((packageJson.devDependencies ?? {}) as Record<string, string>),
		};
		return packageName in dependencies;
	} catch {
		return false;
	}
}

async function hasPackageDependencyInAncestors(
	projectDir: string,
	packageName: string,
): Promise<boolean> {
	let currentDir = projectDir;

	while (true) {
		try {
			const packageJsonContent = await readFile(
				join(currentDir, "package.json"),
				"utf-8",
			);
			if (hasPackageDependency(packageJsonContent, packageName)) {
				return true;
			}
		} catch {
			// Keep walking upward.
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return false;
		}

		currentDir = parentDir;
	}
}

export async function detectNextJsProject(
	projectDir: string,
): Promise<string | null> {
	const configFiles = ["next.config.ts", "next.config.mjs", "next.config.js"];

	for (const configFile of configFiles) {
		try {
			await access(join(projectDir, configFile));
			logger.info("Detected Next.js project", { configFile });
			return configFile;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No Next.js configuration found");
	return null;
}

export async function detectSimpleWorker(
	projectDir: string,
): Promise<string | null> {
	const entrypoints = ["index.ts", "src/index.ts"];

	for (const entrypoint of entrypoints) {
		try {
			await access(join(projectDir, entrypoint));
			logger.info("Detected simple worker project", { entrypoint });
			return entrypoint;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No simple worker entrypoint found");
	return null;
}

export async function detectNuxtProject(
	projectDir: string,
): Promise<string | null> {
	const configFiles = ["nuxt.config.ts", "nuxt.config.js"];

	for (const configFile of configFiles) {
		try {
			await access(join(projectDir, configFile));
			logger.info("Detected Nuxt project", { configFile });
			return configFile;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No Nuxt configuration found");
	return null;
}

export async function detectViteCloudflareProject(
	projectDir: string,
): Promise<string | null> {
	const configFiles = [
		"vite.config.ts",
		"vite.config.mts",
		"vite.config.js",
		"vite.config.mjs",
	];

	let viteConfigFile: string | null = null;
	for (const configFile of configFiles) {
		try {
			await access(join(projectDir, configFile));
			viteConfigFile = configFile;
			break;
		} catch {
			// Continue searching
		}
	}

	if (!viteConfigFile) {
		logger.info("No Vite configuration found");
		return null;
	}

	try {
		await readFile(join(projectDir, "package.json"), "utf-8");
		if (
			await hasPackageDependencyInAncestors(
				projectDir,
				"@cloudflare/vite-plugin",
			)
		) {
			logger.info("Detected Cloudflare Vite project", { viteConfigFile });
			return viteConfigFile;
		}
	} catch {
		// Missing package.json or unreadable package.json means this is not the adapter we want.
	}

	logger.info(
		"Vite configuration found, but Cloudflare Vite plugin not detected",
	);
	return null;
}

export async function modifyNextConfigForStandalone(
	projectDir: string,
	configFileName: string,
	deploymentId?: string,
): Promise<void> {
	const configPath = join(projectDir, configFileName);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Modifying next.config to set output: 'standalone'...",
		);
	}

	logger.info("Modifying next.config for standalone output", {
		configFile: configFileName,
	});

	try {
		const originalConfig = await readFile(configPath, "utf-8");

		// Check if output is already set
		if (originalConfig.includes("output:")) {
			logger.info("Config already contains output setting, modifying...");

			// Replace any existing output setting with 'standalone'
			const modifiedConfig = originalConfig.replace(
				/output:\s*['"].*?['"]/g,
				"output: 'standalone'",
			);
			await writeFile(configPath, modifiedConfig, "utf-8");
		} else {
			// Add output: 'standalone' to the config
			logger.info("Adding output: 'standalone' to config");

			// Try to find opening brace and add the output property
			// This regex handles various patterns:
			// - const nextConfig: NextConfig = {
			// - const nextConfig = {
			// - export default {
			// - defineNextConfig({
			const modifiedConfig = originalConfig.replace(
				/((?:const\s+\w+(?:\s*:\s*[^=]+)?\s*=|export\s+default|defineNextConfig\()\s*\{)(\s*)/,
				(_match: string, p1: string, p2: string) => {
					// If there's whitespace after {, preserve it and add output
					if (p2.includes("\n")) {
						return `${p1}\n  output: 'standalone',${p2}`;
					}
					// If it's an empty object or inline, add output with newline and closing brace spacing
					if (p2.trim() === "") {
						return `${p1}\n  output: 'standalone',\n`;
					}
					return `${p1}\n  output: 'standalone',${p2}`;
				},
			);

			await writeFile(configPath, modifiedConfig, "utf-8");
		}

		logger.info("Successfully modified next.config");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"next.config modified successfully",
			);
		}
	} catch (error) {
		logger.error(
			"Failed to modify next.config",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new Error(`Failed to modify next.config: ${String(error)}`);
	}
}
