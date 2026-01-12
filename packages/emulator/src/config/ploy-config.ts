import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

export interface PloyConfig {
	kind: "dynamic" | "worker";
	build?: string;
	out?: string;
	main?: string;
	db?: Record<string, string>;
	queue?: Record<string, string>;
	workflow?: Record<string, string>;
	ai?: boolean;
}

export function readPloyConfig(
	projectDir: string,
	configPath?: string,
): PloyConfig {
	const configFile = configPath || "ploy.yaml";
	const fullPath = join(projectDir, configFile);

	if (!existsSync(fullPath)) {
		throw new Error(`Config file not found: ${fullPath}`);
	}

	const content = readFileSync(fullPath, "utf-8");
	const config = parse(content) as PloyConfig;

	if (!config.kind) {
		throw new Error(`Missing required field 'kind' in ${configFile}`);
	}

	if (config.kind !== "dynamic" && config.kind !== "worker") {
		throw new Error(
			`Invalid kind '${config.kind}' in ${configFile}. Must be 'dynamic' or 'worker'`,
		);
	}

	return config;
}

export function getWorkerEntryPoint(
	projectDir: string,
	config: PloyConfig,
): string {
	if (config.main) {
		return join(projectDir, config.main);
	}

	if (config.out) {
		return join(projectDir, config.out, "index.js");
	}

	const defaultPaths = [
		join(projectDir, "src", "index.ts"),
		join(projectDir, "src", "index.js"),
		join(projectDir, "index.ts"),
		join(projectDir, "index.js"),
	];

	for (const path of defaultPaths) {
		if (existsSync(path)) {
			return path;
		}
	}

	throw new Error(
		"Could not find worker entry point. Specify 'main' in ploy.yaml",
	);
}

export function hasBindings(config: PloyConfig): boolean {
	return !!(config.db || config.queue || config.workflow || config.ai);
}
