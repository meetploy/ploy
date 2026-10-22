import {
	access,
	cp,
	mkdir,
	readdir,
	readFile,
	stat,
	writeFile,
} from "fs/promises";
import { basename, dirname, join, resolve, sep } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import {
	ensureTemporaryWranglerConfig,
	type PloyConfig,
	type PloyAssetsConfig,
} from "./ploy-config.js";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface DynamicAssetConfig {
	binding?: string;
	notFoundHandling?: PloyAssetsConfig["not_found_handling"];
	runWorkerFirst?: boolean | string[];
}

export interface BuildViteCloudflareResult {
	outputDir: string;
	assetsDir?: string;
	assetConfig?: DynamicAssetConfig;
}

interface WranglerAssetsConfig {
	binding?: string;
	directory?: string;
	not_found_handling?: PloyAssetsConfig["not_found_handling"];
	run_worker_first?: boolean | string[];
}

interface WranglerConfig {
	main?: string;
	assets?: WranglerAssetsConfig;
}

export interface BuildViteCloudflareOptions {
	workingDir: string;
	buildCommandDir: string;
	packageManager: PackageManagerConfig;
	ployConfig?: PloyConfig | null;
	customBuildCommand?: string;
	customOutDir?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

function stripJsonComments(content: string): string {
	let stripped = "";
	let inString = false;
	let stringQuote = "";
	let isEscaped = false;

	for (let index = 0; index < content.length; index += 1) {
		const currentChar = content[index];
		const nextChar = content[index + 1];

		if (inString) {
			stripped += currentChar;

			if (isEscaped) {
				isEscaped = false;
				continue;
			}

			if (currentChar === "\\") {
				isEscaped = true;
				continue;
			}

			if (currentChar === stringQuote) {
				inString = false;
				stringQuote = "";
			}

			continue;
		}

		if (currentChar === '"' || currentChar === "'") {
			inString = true;
			stringQuote = currentChar;
			stripped += currentChar;
			continue;
		}

		if (currentChar === "/" && nextChar === "/") {
			index += 2;
			while (index < content.length && content[index] !== "\n") {
				index += 1;
			}
			if (index < content.length) {
				stripped += "\n";
			}
			continue;
		}

		if (currentChar === "/" && nextChar === "*") {
			index += 2;
			while (
				index < content.length - 1 &&
				!(content[index] === "*" && content[index + 1] === "/")
			) {
				if (content[index] === "\n") {
					stripped += "\n";
				}
				index += 1;
			}
			index += 1;
			continue;
		}

		stripped += currentChar;
	}

	return stripped;
}

function stripJsonTrailingCommas(content: string): string {
	let stripped = "";
	let inString = false;
	let stringQuote = "";
	let isEscaped = false;

	for (let index = 0; index < content.length; index += 1) {
		const currentChar = content[index];

		if (inString) {
			stripped += currentChar;

			if (isEscaped) {
				isEscaped = false;
				continue;
			}

			if (currentChar === "\\") {
				isEscaped = true;
				continue;
			}

			if (currentChar === stringQuote) {
				inString = false;
				stringQuote = "";
			}

			continue;
		}

		if (currentChar === '"' || currentChar === "'") {
			inString = true;
			stringQuote = currentChar;
			stripped += currentChar;
			continue;
		}

		if (currentChar === ",") {
			let lookahead = index + 1;
			while (
				lookahead < content.length &&
				/\s/.test(content[lookahead] ?? "")
			) {
				lookahead += 1;
			}

			if (content[lookahead] === "}" || content[lookahead] === "]") {
				continue;
			}
		}

		stripped += currentChar;
	}

	return stripped;
}

function parseJsonc(content: string): WranglerConfig {
	return JSON.parse(
		stripJsonTrailingCommas(stripJsonComments(content)),
	) as WranglerConfig;
}

function getPathDepth(filePath: string): number {
	return filePath.split(sep).length;
}

async function findWranglerConfigs(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const wranglerConfigs: string[] = [];

	for (const entry of entries) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			wranglerConfigs.push(...(await findWranglerConfigs(fullPath)));
			continue;
		}

		if (entry.name === "wrangler.json" || entry.name === "wrangler.jsonc") {
			wranglerConfigs.push(fullPath);
		}
	}

	return wranglerConfigs;
}

async function findGeneratedWranglerConfig(outputDir: string): Promise<string> {
	const configs = await findWranglerConfigs(outputDir);
	const sortedConfigs = configs.sort(
		(a, b) => getPathDepth(b) - getPathDepth(a),
	);

	for (const configPath of sortedConfigs) {
		try {
			const content = await readFile(configPath, "utf-8");
			const config = parseJsonc(content);
			if (!config.main) {
				continue;
			}

			const generatedMainPath = resolve(dirname(configPath), config.main);
			const mainStats = await stat(generatedMainPath).catch(() => null);
			if (mainStats?.isFile()) {
				return configPath;
			}
		} catch (error) {
			logger.warn("Failed to inspect potential generated wrangler config", {
				configPath,
				error,
			});
		}
	}

	throw new Error(
		`Cloudflare Vite build did not produce a wrangler.json with a main entry under ${outputDir}`,
	);
}

async function copyWorkerOutputToCanonicalRoot(
	outputDir: string,
	workerOutputDir: string,
): Promise<void> {
	if (outputDir === workerOutputDir) {
		return;
	}

	const entries = await readdir(workerOutputDir, { withFileTypes: true });
	for (const entry of entries) {
		const sourcePath = join(workerOutputDir, entry.name);
		const targetPath = join(outputDir, entry.name);
		await cp(sourcePath, targetPath, {
			force: true,
			recursive: entry.isDirectory(),
		});
	}
}

export async function buildViteCloudflareProject(
	options: BuildViteCloudflareOptions,
): Promise<BuildViteCloudflareResult> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		ployConfig,
		customBuildCommand,
		customOutDir,
		environmentVariables,
		deploymentId,
	} = options;

	const buildCommand =
		customBuildCommand ??
		(packageManager.name === "npm"
			? "npm run build"
			: packageManager.name === "yarn"
				? "yarn run build"
				: "pnpm run build");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			customBuildCommand
				? `Running custom build command: ${customBuildCommand}...`
				: "Running Vite Cloudflare build...",
		);
	}

	const temporaryWranglerConfig = await ensureTemporaryWranglerConfig(
		workingDir,
		ployConfig ?? {},
		{
			name: basename(workingDir),
		},
	);

	const buildResult = await (async () => {
		try {
			return await execStream(buildCommand, {
				cwd: buildCommandDir,
				env: {
					...(environmentVariables ?? {}),
					NODE_ENV: "production",
				},
				deploymentId,
				command: buildCommand,
			});
		} finally {
			await temporaryWranglerConfig.cleanup();
		}
	})();

	if (buildResult.exitCode !== 0) {
		throw new Error(
			`Vite Cloudflare build failed: ${String(buildResult.stderr)}`,
		);
	}

	const outputDir = join(workingDir, customOutDir ?? "dist");
	await access(outputDir);

	const generatedWranglerConfigPath =
		await findGeneratedWranglerConfig(outputDir);
	const generatedWranglerDir = dirname(generatedWranglerConfigPath);
	const generatedWranglerConfig = parseJsonc(
		await readFile(generatedWranglerConfigPath, "utf-8"),
	);
	const fallbackAssetsConfig = ployConfig?.assets;

	if (!generatedWranglerConfig.main) {
		throw new Error(
			`Generated wrangler config is missing main: ${generatedWranglerConfigPath}`,
		);
	}

	const builtMainPath = resolve(
		generatedWranglerDir,
		generatedWranglerConfig.main,
	);
	const builtMainStats = await stat(builtMainPath).catch(() => null);
	if (!builtMainStats?.isFile()) {
		throw new Error(`Generated wrangler main file not found: ${builtMainPath}`);
	}

	await copyWorkerOutputToCanonicalRoot(outputDir, generatedWranglerDir);

	let assetsDir: string | undefined;
	if (generatedWranglerConfig.assets?.directory) {
		assetsDir = resolve(
			generatedWranglerDir,
			generatedWranglerConfig.assets.directory,
		);
		await access(assetsDir);
	}

	const manifest = {
		version: 1,
		mainModule: generatedWranglerConfig.main.replace(/^\.\//, ""),
		assets: assetsDir
			? {
					binding:
						generatedWranglerConfig.assets?.binding ??
						fallbackAssetsConfig?.binding,
					notFoundHandling:
						generatedWranglerConfig.assets?.not_found_handling ??
						fallbackAssetsConfig?.not_found_handling,
					runWorkerFirst:
						generatedWranglerConfig.assets?.run_worker_first ??
						fallbackAssetsConfig?.run_worker_first,
				}
			: undefined,
	};

	await mkdir(outputDir, { recursive: true });
	await writeFile(
		join(outputDir, "ploy-manifest.json"),
		JSON.stringify(manifest, null, "\t"),
		"utf-8",
	);

	logger.info("Normalized Cloudflare Vite build output", {
		outputDir,
		generatedWranglerConfigPath,
		assetsDir,
		mainModule: manifest.mainModule,
	});

	return {
		outputDir,
		assetsDir,
		assetConfig: manifest.assets,
	};
}
