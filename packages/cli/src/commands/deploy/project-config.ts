/**
 * Project Configuration Management
 *
 * Stores project-specific configuration in .ploy/project.json
 * This links a local directory to a Ploy project.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ProjectConfig {
	projectId: string;
	projectName: string;
	organizationId: string;
	repositoryFullName: string;
}

const CONFIG_DIR = ".ploy";
const CONFIG_FILE = "project.json";

function getConfigDir(projectDir: string): string {
	return join(projectDir, CONFIG_DIR);
}

function getConfigPath(projectDir: string): string {
	return join(getConfigDir(projectDir), CONFIG_FILE);
}

async function ensureConfigDir(projectDir: string): Promise<void> {
	const configDir = getConfigDir(projectDir);
	if (!existsSync(configDir)) {
		await mkdir(configDir, { recursive: true });
	}
}

export async function readProjectConfig(
	projectDir: string,
): Promise<ProjectConfig | null> {
	const configPath = getConfigPath(projectDir);

	try {
		if (!existsSync(configPath)) {
			return null;
		}
		const content = await readFile(configPath, "utf-8");
		return JSON.parse(content) as ProjectConfig;
	} catch {
		// Config doesn't exist or is invalid
		return null;
	}
}

export async function writeProjectConfig(
	projectDir: string,
	config: ProjectConfig,
): Promise<void> {
	await ensureConfigDir(projectDir);
	const configPath = getConfigPath(projectDir);
	await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

export async function deleteProjectConfig(projectDir: string): Promise<void> {
	const configPath = getConfigPath(projectDir);
	if (existsSync(configPath)) {
		const { unlink } = await import("node:fs/promises");
		await unlink(configPath);
	}
}

export function getConfigDirectory(): string {
	return CONFIG_DIR;
}
