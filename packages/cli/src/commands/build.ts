import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { readPloyConfigSync, validatePloyConfig } from "@meetploy/tools/cli";

interface BuildCommandOptions {
	config?: string;
}

function detectPackageManager(): "npm" | "yarn" | "pnpm" {
	const cwd = process.cwd();

	if (existsSync(join(cwd, "pnpm-lock.yaml"))) {
		return "pnpm";
	}
	if (existsSync(join(cwd, "yarn.lock"))) {
		return "yarn";
	}
	return "npm";
}

function runWranglerBuild(): Promise<void> {
	return new Promise((resolve, reject) => {
		const packageManager = detectPackageManager();

		let command: string;
		let args: string[];

		if (packageManager === "npm") {
			command = "npx";
			args = ["wrangler", "build"];
		} else if (packageManager === "yarn") {
			command = "yarn";
			args = ["wrangler", "build"];
		} else {
			command = "pnpm";
			args = ["wrangler", "build"];
		}

		console.log(`Running: ${command} ${args.join(" ")}`);

		const child = spawn(command, args, {
			cwd: process.cwd(),
			stdio: "inherit",
			shell: process.platform === "win32",
		});

		child.on("error", (error) => {
			reject(new Error(`Failed to run wrangler build: ${error.message}`));
		});

		child.on("close", (code) => {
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

	// Read and validate ploy.yaml
	const config = readPloyConfigSync(cwd, options.config);
	validatePloyConfig(config, configFile);

	console.log("Configuration valid.");
	console.log("");

	// Run wrangler build
	await runWranglerBuild();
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
