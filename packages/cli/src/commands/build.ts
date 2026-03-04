import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
	getWorkerEntryPoint,
	readPloyConfigSync,
	validatePloyConfig,
	resolveAgentSDKBindings,
	getCompatibilityFlags,
	getCompatibilityDate,
	type PloyConfig,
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

interface WranglerConfig {
	name?: string;
	main?: string;
	compatibility_date?: string;
	compatibility_flags?: string[];
	[key: string]: unknown;
}

/**
 * Reads an existing wrangler.json or wrangler.toml if present.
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
	entrypoint: string,
	ployConfig: PloyConfig,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const cwd = process.cwd();

		// Read existing wrangler config and merge with detected entrypoint
		const existingConfig = readExistingWranglerConfig(cwd);
		const relativeEntrypoint = relative(cwd, entrypoint);

		// Get compatibility flags and date from ploy config or use defaults
		const compatibilityFlags = getCompatibilityFlags(ployConfig);
		const compatibilityDate = getCompatibilityDate(ployConfig);

		const wranglerConfig: WranglerConfig = {
			...existingConfig,
			// Wrangler requires a name, use placeholder since ploy build doesn't deploy
			name: existingConfig.name || "ploy-build",
			main: relativeEntrypoint,
			// Use compatibility date from config, or from existing wrangler config, or default
			compatibility_date:
				existingConfig.compatibility_date || compatibilityDate,
			// Use compatibility flags from config, or defaults if not set in existing config
			compatibility_flags:
				existingConfig.compatibility_flags || compatibilityFlags,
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

	// Detect worker entrypoint
	const entrypoint = getWorkerEntryPoint(cwd, config);
	console.log(`Using entrypoint: ${relative(cwd, entrypoint)}`);
	console.log("");

	// Run wrangler build with entrypoint and config
	await runWranglerBuild(entrypoint, config);
}

export function parseBuildArgs(args: string[]): BuildCommandOptions {
	const options: BuildCommandOptions = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "-c" || arg === "--config") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error(`Error: ${arg} requires a path argument`);
				process.exit(1);
			}
			options.config = nextArg;
			i++;
		} else if (arg === "-h" || arg === "--help") {
			printBuildHelp();
			process.exit(0);
		}
	}

	return options;
}

export function printBuildHelp() {
	console.log("Usage: ploy build [options]");
	console.log("");
	console.log("Build your Ploy project");
	console.log("");
	console.log("Options:");
	console.log(
		"  -c, --config <path>  Path to config file (default: ploy.yaml)",
	);
	console.log("  -h, --help           Show this help message");
	console.log("");
	console.log("Examples:");
	console.log(
		"  ploy build                     Build using ploy.yaml in current directory",
	);
	console.log(
		"  ploy build -c custom.yaml      Build using a custom config file",
	);
}
