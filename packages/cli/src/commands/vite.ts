/**
 * Vite Command - Run Cloudflare Vite with ploy.yaml config
 *
 * All arguments besides --ploy-config are passed through to vite.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { Command } from "commander";

import { findViteBinary } from "@/lib/vite-dev.js";

interface TemporaryDirectoryHandle {
	path: string;
	cleanup: () => Promise<void>;
}

async function createTemporaryDirectory(
	prefix: string,
): Promise<TemporaryDirectoryHandle> {
	const path = await mkdtemp(join(tmpdir(), prefix));

	return {
		path,
		cleanup: async () => {
			await rm(path, {
				force: true,
				recursive: true,
			});
		},
	};
}

/**
 * Extracts --ploy-config from the passthrough args so it can appear anywhere
 * on the command line (e.g. `ploy vite dev --port 3000 --ploy-config x`).
 */
function extractPloyConfig(args: string[]): {
	config?: string;
	viteArgs: string[];
} {
	const viteArgs: string[] = [];
	let config: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--ploy-config") {
			const value = args[i + 1];
			if (!value || value.startsWith("-")) {
				console.error(`Error: ${arg} requires a path argument`);
				process.exit(1);
			}
			config = value;
			i++;
			continue;
		}

		if (arg.startsWith("--ploy-config=")) {
			config = arg.slice("--ploy-config=".length);
			continue;
		}

		viteArgs.push(arg);
	}

	return { config, viteArgs };
}

export function createViteCommand(): Command {
	return new Command("vite")
		.description("Run Cloudflare Vite with ploy.yaml config")
		.argument("<mode>", "Vite mode: build or dev")
		.argument("[viteArgs...]", "Arguments passed through to vite")
		.option("--ploy-config <path>", "Path to ploy config file")
		.allowUnknownOption()
		.passThroughOptions()
		.helpOption(false)
		.addHelpText("after", "\nDocs: https://docs.meetploy.com/vite")
		.action(
			async (
				mode: string,
				viteArgs: string[],
				options: { ployConfig?: string },
			) => {
				if (mode !== "build" && mode !== "dev") {
					console.error("Usage: ploy vite <build|dev> [options]");
					console.error("Docs: https://docs.meetploy.com/vite");
					process.exit(1);
				}

				const extracted = extractPloyConfig(viteArgs);
				await runCloudflareViteCommand({
					config: options.ployConfig ?? extracted.config,
					mode,
					viteArgs: extracted.viteArgs,
				});
			},
		);
}

async function runCloudflareViteCommand(options: {
	config?: string;
	mode: "build" | "dev";
	viteArgs: string[];
}): Promise<void> {
	const projectDir = process.cwd();
	const {
		readPloyConfigSync,
		validatePloyConfig,
		resolveAgentSDKBindings,
		ensureTemporaryWranglerConfig,
	} = await import("@meetploy/tools/cli");
	const rawConfig = readPloyConfigSync(projectDir, options.config);
	validatePloyConfig(rawConfig, options.config ?? "ploy.yaml");
	const config = resolveAgentSDKBindings(rawConfig);
	const temporaryWranglerConfig = await ensureTemporaryWranglerConfig(
		projectDir,
		config,
		{
			name: basename(projectDir),
		},
	);
	const temporaryRegistryDir = await createTemporaryDirectory(
		`ploy-miniflare-${basename(projectDir)}-${options.mode}-`,
	);
	const childEnv = {
		...process.env,
		MINIFLARE_REGISTRY_PATH: temporaryRegistryDir.path,
		WRANGLER_REGISTRY_PATH: temporaryRegistryDir.path,
	};
	const viteBin = findViteBinary(projectDir);
	const viteProcess = viteBin.includes("npx")
		? spawn("npx", ["vite", options.mode, ...options.viteArgs], {
				cwd: projectDir,
				env: childEnv,
				stdio: "inherit",
				shell: true,
			})
		: spawn(viteBin, [options.mode, ...options.viteArgs], {
				cwd: projectDir,
				env: childEnv,
				stdio: "inherit",
				shell: true,
			});

	const cleanup = async (exitCode?: number) => {
		await temporaryWranglerConfig.cleanup();
		await temporaryRegistryDir.cleanup();
		if (exitCode !== undefined) {
			process.exit(exitCode);
		}
	};

	process.on("SIGINT", async () => {
		viteProcess.kill("SIGTERM");
		await cleanup(0);
	});

	process.on("SIGTERM", async () => {
		viteProcess.kill("SIGTERM");
		await cleanup(0);
	});

	viteProcess.on("error", async () => {
		await cleanup(1);
	});

	viteProcess.on("exit", async (code) => {
		await cleanup(code ?? 0);
	});
}
