import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

interface PloyConfig {
	kind?: "nextjs" | "static" | "dynamic" | "worker";
	build?: string;
	out?: string;
	main?: string;
	base?: string;
	monorepo?: boolean;
	ai?: boolean;
	db?: Record<string, string>;
	queue?: Record<string, string>;
	workflow?: Record<string, string>;
}

interface BuildCommandOptions {
	config?: string;
}

function readPloyConfig(projectDir: string, configPath?: string): PloyConfig {
	const configFile = configPath || "ploy.yaml";
	const fullPath = join(projectDir, configFile);

	if (!existsSync(fullPath)) {
		throw new Error(`Config file not found: ${fullPath}`);
	}

	const content = readFileSync(fullPath, "utf-8");
	const config = parseYaml(content) as PloyConfig;

	return config;
}

function validatePloyConfig(config: PloyConfig, configFile: string): void {
	// Validate kind if provided
	if (config.kind !== undefined) {
		const validKinds = ["nextjs", "static", "dynamic", "worker"];
		if (!validKinds.includes(config.kind)) {
			throw new Error(
				`Invalid kind '${config.kind}' in ${configFile}. Must be one of: ${validKinds.join(", ")}`,
			);
		}
	}

	// Validate out path if provided
	if (config.out !== undefined) {
		if (typeof config.out !== "string") {
			throw new Error(`'out' in ${configFile} must be a string`);
		}
		if (config.out.startsWith("/")) {
			throw new Error(`'out' in ${configFile} must be a relative path`);
		}
		if (config.out.includes("..")) {
			throw new Error(
				`'out' in ${configFile} cannot contain path traversal (..)`,
			);
		}
	}

	// Validate base path if provided
	if (config.base !== undefined) {
		if (typeof config.base !== "string") {
			throw new Error(`'base' in ${configFile} must be a string`);
		}
		if (config.base.startsWith("/")) {
			throw new Error(`'base' in ${configFile} must be a relative path`);
		}
		if (config.base.includes("..")) {
			throw new Error(
				`'base' in ${configFile} cannot contain path traversal (..)`,
			);
		}
	}

	// Validate main path if provided
	if (config.main !== undefined) {
		if (typeof config.main !== "string") {
			throw new Error(`'main' in ${configFile} must be a string`);
		}
		if (config.main.startsWith("/")) {
			throw new Error(`'main' in ${configFile} must be a relative path`);
		}
		if (config.main.includes("..")) {
			throw new Error(
				`'main' in ${configFile} cannot contain path traversal (..)`,
			);
		}
	}

	// Validate build command if provided
	if (config.build !== undefined && typeof config.build !== "string") {
		throw new Error(`'build' in ${configFile} must be a string`);
	}

	// Validate binding configurations
	validateBindings(config.db, "db", configFile);
	validateBindings(config.queue, "queue", configFile);
	validateBindings(config.workflow, "workflow", configFile);

	// Validate ai flag if provided
	if (config.ai !== undefined && typeof config.ai !== "boolean") {
		throw new Error(`'ai' in ${configFile} must be a boolean`);
	}

	// Validate monorepo flag if provided
	if (config.monorepo !== undefined && typeof config.monorepo !== "boolean") {
		throw new Error(`'monorepo' in ${configFile} must be a boolean`);
	}
}

function validateBindings(
	bindings: Record<string, string> | undefined,
	bindingType: string,
	configFile: string,
): void {
	if (bindings === undefined) {
		return;
	}

	if (typeof bindings !== "object" || bindings === null) {
		throw new Error(`'${bindingType}' in ${configFile} must be an object`);
	}

	for (const [bindingName, resourceName] of Object.entries(bindings)) {
		// Binding names should be UPPERCASE_WITH_UNDERSCORES
		if (!/^[A-Z][A-Z0-9_]*$/.test(bindingName)) {
			throw new Error(
				`Invalid ${bindingType} binding name '${bindingName}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., DB, USERS_DB)`,
			);
		}

		// Resource names should be lowercase_with_underscores
		if (typeof resourceName !== "string") {
			throw new Error(
				`${bindingType} binding '${bindingName}' in ${configFile} must have a string value`,
			);
		}
		if (!/^[a-z][a-z0-9_]*$/.test(resourceName)) {
			throw new Error(
				`Invalid ${bindingType} resource name '${resourceName}' for binding '${bindingName}' in ${configFile}. ` +
					`Resource names must be lowercase with underscores (e.g., default, users_db)`,
			);
		}
	}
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
	const config = readPloyConfig(cwd, options.config);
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
