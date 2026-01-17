/**
 * CLI Configuration Management
 *
 * Stores CLI configuration and credentials in ~/.ploy/config.json
 */

import { existsSync } from "node:fs";
import { chmod, readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PloyCliConfig {
	auth?: {
		accessToken?: string;
		expiresAt?: string;
	};
	apiUrl?: string;
}

const CONFIG_DIR = join(homedir(), ".ploy");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

export function getConfigDir(): string {
	return CONFIG_DIR;
}

export function getConfigFile(): string {
	return CONFIG_FILE;
}

export async function ensureConfigDir(): Promise<void> {
	if (!existsSync(CONFIG_DIR)) {
		await mkdir(CONFIG_DIR, { recursive: true });
	}
}

export async function readConfig(): Promise<PloyCliConfig> {
	try {
		if (!existsSync(CONFIG_FILE)) {
			return {};
		}
		const content = await readFile(CONFIG_FILE, "utf-8");
		return JSON.parse(content) as PloyCliConfig;
	} catch (error) {
		console.warn(`Warning: Could not read config file: ${error}`);
		return {};
	}
}

export async function writeConfig(config: PloyCliConfig): Promise<void> {
	await ensureConfigDir();
	await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n", "utf-8");
	// Set restrictive file permissions (owner read/write only) to protect stored credentials
	await chmod(CONFIG_FILE, 0o600);
}

export async function updateConfig(
	updates: Partial<PloyCliConfig>,
): Promise<PloyCliConfig> {
	const config = await readConfig();
	const newConfig = { ...config, ...updates };
	await writeConfig(newConfig);
	return newConfig;
}

export async function getAuthToken(): Promise<string | undefined> {
	// Environment variables take precedence
	const envToken = process.env.PLOY_API_TOKEN || process.env.PLOY_API_KEY;
	if (envToken) {
		return envToken;
	}

	// Fall back to stored config
	const config = await readConfig();
	if (config.auth?.accessToken) {
		// Check if token is expired
		if (config.auth.expiresAt) {
			const expiresAt = new Date(config.auth.expiresAt);
			if (expiresAt <= new Date()) {
				console.warn(
					"Warning: Stored access token has expired. Please run 'ploy auth login' again.",
				);
				// Auto-clear expired token to avoid repeated warnings
				await clearAuthToken();
				return undefined;
			}
		}
		return config.auth.accessToken;
	}

	return undefined;
}

export async function setAuthToken(
	accessToken: string,
	expiresInSeconds?: number,
): Promise<void> {
	const auth: PloyCliConfig["auth"] = {
		accessToken,
	};

	if (expiresInSeconds) {
		const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
		auth.expiresAt = expiresAt.toISOString();
	}

	await updateConfig({ auth });
}

export async function clearAuthToken(): Promise<void> {
	const config = await readConfig();
	delete config.auth;
	await writeConfig(config);
}

export async function getApiUrl(): Promise<string> {
	// Environment variable takes precedence
	if (process.env.PLOY_API_URL) {
		return process.env.PLOY_API_URL;
	}

	// Fall back to stored config
	const config = await readConfig();
	if (config.apiUrl) {
		return config.apiUrl;
	}

	// Default
	return "https://api.meetploy.com";
}
