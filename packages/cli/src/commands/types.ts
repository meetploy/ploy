import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";

import { stringify as stringifyYaml } from "yaml";

import { readPloyConfig, resolveAgentSDKBindings } from "@meetploy/tools/cli";

import { generateEnvType } from "./types-generator.js";

interface TsConfig {
	include?: string[];
	[key: string]: unknown;
}

async function updateTsConfigInclude(
	cwd: string,
	outputPath: string,
): Promise<boolean> {
	const tsconfigPath = join(cwd, "tsconfig.json");

	try {
		const content = await readFile(tsconfigPath, "utf-8");
		const tsconfig = JSON.parse(content) as TsConfig;

		// Initialize include array if it doesn't exist
		if (!tsconfig.include) {
			tsconfig.include = [];
		}

		// Check if the output path is already in include
		if (tsconfig.include.includes(outputPath)) {
			return false;
		}

		// Add the output path to include
		tsconfig.include.push(outputPath);

		// Write back with proper formatting (tabs for indentation)
		await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, "\t") + "\n");
		return true;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error) {
			if (error.code === "ENOENT") {
				// tsconfig.json doesn't exist, skip
				return false;
			}
		}
		// For other errors (like JSON parse errors), log warning but continue
		console.warn(`Warning: Could not update tsconfig.json: ${error}`);
		return false;
	}
}

interface TypesCommandOptions {
	output?: string;
}

function getOutputPath(options: TypesCommandOptions): string {
	if (options.output) {
		return options.output;
	}
	return "env.d.ts";
}

/**
 * Checks if @meetploy/agent-sdk is listed as a dependency in package.json.
 */
function hasAgentSDKDependency(cwd: string): boolean {
	const pkgPath = join(cwd, "package.json");
	if (!existsSync(pkgPath)) {
		return false;
	}
	try {
		const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as Record<
			string,
			unknown
		>;
		const deps = (pkg.dependencies ?? {}) as Record<string, string>;
		const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;
		return "@meetploy/agent-sdk" in deps || "@meetploy/agent-sdk" in devDeps;
	} catch {
		return false;
	}
}

/**
 * Adds `agentSDK: true` to ploy.yaml if not already present.
 * Rewrites the file with the updated config.
 */
async function addAgentSDKToPloyYaml(cwd: string): Promise<boolean> {
	const configPath = join(cwd, "ploy.yaml");
	if (!existsSync(configPath)) {
		return false;
	}
	try {
		const raw = readFileSync(configPath, "utf-8");
		// Quick check — if agentSDK is already in the file, skip
		if (raw.includes("agentSDK")) {
			return false;
		}

		const config = await readPloyConfig(cwd);
		if (!config || config.agentSDK) {
			return false;
		}

		config.agentSDK = true;

		// Remove the manually specified bindings that agentSDK covers so users
		// don't need to keep them around. Only remove if they exactly match the
		// defaults that agentSDK would inject.
		if (config.ai === true) {
			delete config.ai;
		}
		if (
			config.state &&
			Object.keys(config.state).length === 1 &&
			(config.state.PLOY_AGENT_STATE === "ploy_agent_state" ||
				config.state.PLOY_STATE === "ploy_state" ||
				config.state.STATE === "default")
		) {
			delete config.state;
		}
		if (
			config.fs &&
			Object.keys(config.fs).length === 1 &&
			(config.fs.PLOY_AGENT_FILES === "ploy_agent_files" ||
				config.fs.PLOY_FILES === "ploy_files" ||
				config.fs.FILES === "default")
		) {
			delete config.fs;
		}
		if (config.workflow) {
			const wf = config.workflow;
			if (
				Object.keys(wf).length === 1 &&
				(wf.PLOY_AGENT_WORKFLOW === "ploy_agent_run" ||
					wf.AGENT_WORKFLOW === "agent_run" ||
					(typeof wf.PLOY_AGENT_WORKFLOW === "object" &&
						wf.PLOY_AGENT_WORKFLOW.name === "ploy_agent_run") ||
					(typeof wf.AGENT_WORKFLOW === "object" &&
						wf.AGENT_WORKFLOW.name === "agent_run"))
			) {
				delete config.workflow;
			}
		}
		if (
			config.timer &&
			Object.keys(config.timer).length === 1 &&
			(config.timer.PLOY_AGENT_SCHEDULER === "ploy_agent_scheduler" ||
				config.timer.PLOY_SCHEDULER === "ploy_scheduler" ||
				config.timer.SCHEDULER === "default")
		) {
			delete config.timer;
		}

		await writeFile(configPath, stringifyYaml(config), "utf-8");
		return true;
	} catch {
		return false;
	}
}

export async function typesCommand(options: TypesCommandOptions = {}) {
	const cwd = process.cwd();

	// Auto-detect agent SDK and add agentSDK: true to ploy.yaml if needed
	if (hasAgentSDKDependency(cwd)) {
		const added = await addAgentSDKToPloyYaml(cwd);
		if (added) {
			console.log(
				"Detected @meetploy/agent-sdk — added agentSDK: true to ploy.yaml",
			);
		}
	}

	// Read ploy.yaml from current directory
	const rawConfig = await readPloyConfig(cwd);

	if (!rawConfig) {
		console.error("Error: ploy.yaml not found in current directory");
		process.exit(1);
	}

	// Expand agentSDK: true into concrete bindings
	const config = resolveAgentSDKBindings(rawConfig);

	// Check if there are any bindings to generate
	const hasBindings =
		config.env ||
		config.ai ||
		config.agentSDK ||
		config.db ||
		config.queue ||
		config.cache ||
		config.state ||
		config.workflow ||
		config.fs ||
		config.timer ||
		config.sandbox ||
		config.cron ||
		config.auth;

	if (!hasBindings) {
		console.log("No bindings found in ploy.yaml. Generating empty Env.");
	}

	// Generate the type file content
	const content = generateEnvType(config);

	// Determine output path
	const outputPath = getOutputPath(options);
	const fullOutputPath = join(cwd, outputPath);

	// Ensure output directory exists
	const outputDir = dirname(fullOutputPath);
	await mkdir(outputDir, { recursive: true });

	// Write the file
	await writeFile(fullOutputPath, content, "utf-8");

	console.log(`Generated ${outputPath}`);

	// Update tsconfig.json to include the generated file
	const updated = await updateTsConfigInclude(cwd, outputPath);
	if (updated) {
		console.log(`Updated tsconfig.json to include ${outputPath}`);
	}

	process.exit(0);
}

export function parseTypesArgs(args: string[]): TypesCommandOptions {
	const options: TypesCommandOptions = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "-o" || arg === "--output") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error(`Error: ${arg} requires a path argument`);
				process.exit(1);
			}
			options.output = nextArg;
			i++;
		} else if (arg === "-h" || arg === "--help") {
			printTypesHelp();
			process.exit(0);
		}
	}

	return options;
}

export function printTypesHelp() {
	console.log("Usage: ploy types [options]");
	console.log("");
	console.log("Generate TypeScript types from ploy.yaml bindings");
	console.log("");
	console.log("Options:");
	console.log("  -o, --output <path>  Output file path (default: env.d.ts)");
	console.log("  -h, --help           Show this help message");
	console.log("");
	console.log("Examples:");
	console.log(
		"  ploy types                    Generate env.d.ts in current directory",
	);
	console.log("  ploy types -o env.d.ts    Generate types to specific path");
}
