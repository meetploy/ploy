import { access, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";

import { parse } from "@babel/parser";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import type { Node } from "@babel/types";

const exportGuidance = `For Next.js output: "export", use kind: static, build: pnpm build and out: out in ploy.yaml (the build script should run next build).`;

// Inspect only the exported config, without evaluating customer code. A config
// function or other computed value is not safe to rewrite; advise instead.
function standaloneConfig(source: string): string | "export" | undefined {
	const { program } = parse(source, {
		sourceType: "unambiguous",
		plugins: ["typescript"],
	});
	const constants = new Map<string, Node>();
	let config: Node | undefined;
	for (const statement of program.body) {
		if (
			statement.type === "VariableDeclaration" &&
			statement.kind === "const"
		) {
			for (const { id, init } of statement.declarations) {
				if (id.type === "Identifier" && init) {
					constants.set(id.name, init);
				}
			}
		} else if (statement.type === "ExportDefaultDeclaration") {
			config = statement.declaration;
		} else if (
			statement.type === "ExpressionStatement" &&
			statement.expression.type === "AssignmentExpression"
		) {
			const { left, right } = statement.expression;
			if (
				left.type === "MemberExpression" &&
				left.object.type === "Identifier" &&
				left.object.name === "module" &&
				left.property.type === "Identifier" &&
				left.property.name === "exports"
			) {
				config = right;
			}
		}
	}
	function unwrap(
		node: Node | undefined,
		allowWrapper = false,
	): Node | undefined {
		const seen = new Set<Node>();
		while (node && !seen.has(node)) {
			seen.add(node);
			if (node.type === "Identifier") {
				node = constants.get(node.name);
			} else if (
				node.type === "TSAsExpression" ||
				node.type === "TSSatisfiesExpression"
			) {
				node = node.expression;
			} else if (
				allowWrapper &&
				node.type === "CallExpression" &&
				node.callee.type === "Identifier" &&
				node.callee.name === "defineNextConfig" &&
				node.arguments.length === 1
			) {
				node = node.arguments[0];
			} else {
				return node;
			}
		}
		return undefined;
	}
	const object = unwrap(config, true);
	if (object?.type !== "ObjectExpression" || typeof object.start !== "number") {
		return undefined;
	}
	// Later properties take precedence. Only follow statically known spreads;
	// never rewrite a shared defaults object or execute a config factory.
	type Output = "absent" | "standalone" | "export" | "unknown";
	const resolved = new Map<Node, Output>();
	function outputOf(node: Node | undefined, depth = 0): Output {
		if (node?.type !== "ObjectExpression" || depth > 32) {
			return "unknown";
		}
		const prior = resolved.get(node);
		if (prior) {
			return prior;
		}
		resolved.set(node, "unknown");
		for (let index = node.properties.length - 1; index >= 0; index--) {
			const prop = node.properties[index];
			if (prop.type === "SpreadElement") {
				const spread = outputOf(unwrap(prop.argument), depth + 1);
				if (spread !== "absent") {
					return spread;
				}
				continue;
			}
			const { key } = prop;
			if (prop.computed && key.type !== "StringLiteral") {
				return "unknown";
			}
			if (
				(key.type === "Identifier" && key.name === "output") ||
				(key.type === "StringLiteral" && key.value === "output")
			) {
				if (prop.type !== "ObjectProperty") {
					return "unknown";
				}
				const value = unwrap(prop.value);
				const output =
					value?.type === "StringLiteral"
						? value.value
						: value?.type === "TemplateLiteral" && !value.expressions.length
							? value.quasis[0].value.cooked
							: undefined;
				return output === "export" || output === "standalone"
					? output
					: "unknown";
			}
		}
		resolved.set(node, "absent");
		return "absent";
	}
	const output = outputOf(object);
	if (output === "export") {
		return output;
	}
	if (output !== "absent") {
		return output === "standalone" ? source : undefined;
	}
	const start = object.start + 1;
	const rest = source.slice(start);
	return `${source.slice(0, start)}\n  output: 'standalone',${rest.startsWith("\n") ? rest : `\n${rest}`}`;
}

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

/**
 * Resolves the simple-worker entrypoint: an explicit `main:` in ploy.yaml
 * takes precedence over convention-based detection (index.ts / src/index.ts),
 * matching how the CLI/emulator resolve entrypoints via getWorkerEntryPoint.
 */
export async function resolveSimpleWorkerEntrypoint(
	projectDir: string,
	ployConfig?: { main?: string } | null,
): Promise<string | null> {
	const configuredMain = ployConfig?.main;

	if (configuredMain) {
		try {
			await access(join(projectDir, configuredMain));
		} catch {
			// The entrypoint may be generated by the project's build command;
			// wrangler build will surface a resolution error if it never appears.
			logger.warn(
				"ploy.yaml 'main' entrypoint not present before build; assuming the build command generates it",
				{ main: configuredMain },
			);
		}
		logger.info("Using worker entrypoint from ploy.yaml 'main'", {
			main: configuredMain,
		});
		return configuredMain;
	}

	return await detectSimpleWorker(projectDir);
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

	if (
		(await hasPackageDependencyInAncestors(projectDir, "@meetploy/vite")) ||
		(await hasPackageDependencyInAncestors(
			projectDir,
			"@cloudflare/vite-plugin",
		))
	) {
		logger.info("Detected Cloudflare Vite project", { viteConfigFile });
		return viteConfigFile;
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
): Promise<"configured" | "unresolved"> {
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

		let modifiedConfig: string | undefined;
		try {
			modifiedConfig = standaloneConfig(originalConfig);
		} catch (error) {
			logger.warn("Could not parse next.config", { error: String(error) });
		}
		if (modifiedConfig === undefined || modifiedConfig === "export") {
			// Worker projects with a plain `output: "export"` have always been built
			// as standalone. Keep them deploying, and say how to publish the export.
			const asWorker = originalConfig.replace(
				/\boutput:\s*(["'])export\1/g,
				"output: 'standalone'",
			);
			if (asWorker !== originalConfig) {
				await writeFile(configPath, asWorker, "utf-8");
				const warning = `${configFileName} sets output: "export", but this project is built as a worker with output: "standalone". ${exportGuidance}`;
				logger.warn(warning);
				if (deploymentId) {
					await addLogEntry(deploymentId, BuildLogLevel.WARNING, warning);
				}
				return modifiedConfig === "export" ? "configured" : "unresolved";
			}
			if (modifiedConfig === "export") {
				throw new Error(
					`Next.js static export cannot run as a worker. ${exportGuidance}`,
				);
			}
			const warning = `Cannot determine Next.js output from ${configFileName}. Worker builds require output: "standalone". ${exportGuidance}`;
			logger.warn(warning);
			if (deploymentId) {
				await addLogEntry(deploymentId, BuildLogLevel.WARNING, warning);
			}
			return "unresolved";
		}
		if (modifiedConfig !== originalConfig) {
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
		return "configured";
	} catch (error) {
		logger.error(
			"Failed to modify next.config",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new Error(`Failed to modify next.config: ${String(error)}`);
	}
}
