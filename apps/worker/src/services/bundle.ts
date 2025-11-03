import { stat } from "fs/promises";
import { join } from "path";

import { build } from "esbuild";

import { db, DeploymentLogLevel, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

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

interface BundleResult {
	success: boolean;
	bundlePath?: string;
	error?: string;
}

export async function bundleOutput(
	outputDir: string,
	projectId: string,
	deploymentId: string,
): Promise<BundleResult> {
	try {
		logger.info("Starting bundling process", {
			projectId,
			deploymentId,
			outputDir,
		});

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Bundling output files...",
		);

		const workerJsPath = join(outputDir, "worker.js");

		// Check if worker.js exists
		try {
			await stat(workerJsPath);
		} catch {
			throw new Error(`worker.js not found at ${workerJsPath}`);
		}

		// Bundle worker.js with esbuild
		const bundleStartTime = Date.now();
		const bundledPath = join(outputDir, "worker.bundle.js");

		logger.info("Running esbuild bundle", {
			entryPoint: workerJsPath,
			outfile: bundledPath,
		});

		await build({
			entryPoints: [workerJsPath],
			bundle: true,
			platform: "browser",
			target: "esnext",
			format: "esm",
			outfile: bundledPath,
			minify: false,
			sourcemap: false,
			external: [],
			// Handle node built-ins that might be used
			conditions: ["workerd", "worker", "browser"],
		});

		const bundleDuration = Date.now() - bundleStartTime;
		const bundleStats = await stat(bundledPath);

		logger.info("Bundle created successfully", {
			bundlePath: bundledPath,
			size: bundleStats.size,
			duration: `${bundleDuration}ms`,
		});

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Bundle created in ${bundleDuration}ms (${Math.round(bundleStats.size / 1024)}KB)`,
			"esbuild",
		);

		return {
			success: true,
			bundlePath: bundledPath,
		};
	} catch (error) {
		logger.error(
			"Bundling failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.ERROR,
			`Bundling failed: ${error instanceof Error ? error.message : String(error)}`,
		);

		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
