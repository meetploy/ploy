import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Command } from "commander";

import {
	getWorkerEntryPoint,
	inferCloudflareViteMain,
	getWranglerConfigFromPloy,
	readPloyConfigSync,
	validatePloyConfig,
	resolveAgentSDKBindings,
	type PloyConfig,
	type WranglerConfig,
} from "@meetploy/tools/cli";

/**
 * Resolves the wrangler binary path from this package's dependencies.
 * This ensures wrangler is found even when @meetploy/cli is a transitive dependency,
 * since pnpm doesn't hoist transitive dependency binaries.
 */
function getWranglerBinPath(): string {
	const wranglerMain = import.meta.resolve("wrangler");
	const wranglerMainPath = fileURLToPath(wranglerMain);
	// wrangler's main is at wrangler-dist/cli.js, bin is at bin/wrangler.js
	const wranglerPackageDir = dirname(dirname(wranglerMainPath));
	return join(wranglerPackageDir, "bin", "wrangler.js");
}

interface BuildCommandOptions {
	config?: string;
}

/**
 * Reads an existing wrangler.json or wrangler.jsonc if present.
 * Returns the parsed config or an empty object.
 */
function readExistingWranglerConfig(cwd: string): WranglerConfig {
	const jsonPath = join(cwd, "wrangler.json");
	const jsoncPath = join(cwd, "wrangler.jsonc");

	if (existsSync(jsonPath)) {
		const content = readFileSync(jsonPath, "utf-8");
		return JSON.parse(content) as WranglerConfig;
	}

	if (existsSync(jsoncPath)) {
		const content = readFileSync(jsoncPath, "utf-8");
		// Strip comments for basic jsonc support
		const stripped = content
			.replace(/\/\/.*$/gm, "")
			.replace(/\/\*[\s\S]*?\*\//g, "");
		return JSON.parse(stripped) as WranglerConfig;
	}

	// Return minimal config if no wrangler config exists
	return {};
}

function runWranglerBuild(
	wranglerMain: string,
	ployConfig: PloyConfig,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const cwd = process.cwd();

		const existingConfig = readExistingWranglerConfig(cwd);
		const generatedConfig = getWranglerConfigFromPloy(ployConfig, {
			name: existingConfig.name || "ploy-build",
			main: wranglerMain,
		});

		const wranglerConfig: WranglerConfig = {
			...existingConfig,
			...generatedConfig,
			compatibility_date:
				ployConfig.compatibility_date ??
				existingConfig.compatibility_date ??
				generatedConfig.compatibility_date,
			compatibility_flags: ployConfig.compatibility_flags
				? generatedConfig.compatibility_flags
				: (existingConfig.compatibility_flags ??
					generatedConfig.compatibility_flags),
			assets:
				existingConfig.assets || generatedConfig.assets
					? {
							...(existingConfig.assets ?? {}),
							...(generatedConfig.assets ?? {}),
						}
					: undefined,
		};

		// Write temporary wrangler config
		const tempConfigPath = join(cwd, ".wrangler-ploy-build.json");
		writeFileSync(tempConfigPath, JSON.stringify(wranglerConfig, null, "\t"));

		// Use the wrangler binary from this package's dependencies directly
		const wranglerBin = getWranglerBinPath();
		const command = "node";
		const args = [wranglerBin, "build", "--config", tempConfigPath];

		console.log(`Running: ${command} ${args.join(" ")}`);

		const child = spawn(command, args, {
			cwd,
			stdio: "inherit",
			shell: process.platform === "win32",
		});

		child.on("error", (error) => {
			// Clean up temp file on error
			try {
				unlinkSync(tempConfigPath);
			} catch {
				// Ignore cleanup errors
			}
			reject(new Error(`Failed to run wrangler build: ${error.message}`));
		});

		child.on("close", (code) => {
			// Clean up temp file
			try {
				unlinkSync(tempConfigPath);
			} catch {
				// Ignore cleanup errors
			}

			if (code === 0) {
				resolve();
			} else {
				reject(new Error(`wrangler build exited with code ${code}`));
			}
		});
	});
}

export async function buildCommand(options: BuildCommandOptions = {}) {
	const cwd = process.cwd();
	const configFile = options.config || "ploy.yaml";

	console.log("Validating ploy.yaml...");

	// Read and validate ploy.yaml, then resolve agentSDK bindings
	const rawConfig = readPloyConfigSync(cwd, options.config);
	validatePloyConfig(rawConfig, configFile);
	const config = resolveAgentSDKBindings(rawConfig);

	console.log("Configuration valid.");
	console.log("");

	const wranglerMain =
		config.main ??
		inferCloudflareViteMain(cwd) ??
		relative(cwd, getWorkerEntryPoint(cwd, config));
	console.log(`Using Wrangler main: ${wranglerMain}`);
	console.log("");

	// Run wrangler build with entrypoint and config
	await runWranglerBuild(wranglerMain, config);
}

export function createBuildCommand(): Command {
	return new Command("build")
		.description("Build your Ploy project")
		.option("-c, --config <path>", "Path to config file (default: ploy.yaml)")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy build                     Build using ploy.yaml in current directory",
				"  ploy build -c custom.yaml      Build using a custom config file",
			].join("\n"),
		)
		.action(async (options: BuildCommandOptions) => {
			await buildCommand(options);
		});
}
