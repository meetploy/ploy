import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import type { PloyConfig } from "./config/ploy-config.js";

interface StoredCliConfig {
	auth?: {
		accessToken?: string;
		expiresAt?: string;
	};
	apiUrl?: string;
}

interface DevAiBindingResponse {
	projectId: string;
	baseUrl: string;
	token: string;
	expiresAt: string;
}

interface DevAiBindingRequest {
	projectId?: string;
	repositoryFullName?: string;
	baseDirectory?: string | null;
}

const CONFIG_FILE = join(homedir(), ".ploy", "config.json");
const DEFAULT_API_URL = "https://api.meetploy.com";

function getManualLoginUrl(apiUrl: string): string {
	try {
		const url = new URL(apiUrl);
		if (url.hostname.startsWith("api.")) {
			url.hostname = url.hostname.slice(4);
		} else if (url.hostname === "localhost" && url.port === "4002") {
			url.port = "3002";
		}
		url.pathname = "/login";
		url.search = "";
		return url.toString();
	} catch {
		return "https://meetploy.com/login";
	}
}

function formatAuthError(apiUrl: string): string {
	const manualLoginUrl = getManualLoginUrl(apiUrl);
	return [
		"AI bindings are enabled in ploy.yaml, but local dev is not authenticated.",
		"",
		"Run:",
		"  ploy auth login",
		"",
		`Login page: ${manualLoginUrl}`,
		"If browser launch fails, 'ploy auth login' will print the OAuth URL you can open manually.",
	].join("\n");
}

function formatProjectResolutionError(
	message: string,
	metadata: {
		repositoryFullName: string;
		baseDirectory: string | null;
	},
): string {
	return [
		message,
		"",
		`Repository: ${metadata.repositoryFullName}`,
		`Base directory: ${metadata.baseDirectory ?? "."}`,
		"",
		"If this checkout is not linked to a hosted Ploy project, set PLOY_DEV_AI_PROJECT_ID",
		"to an AI-enabled project ID, or set PLOY_DEV_AI_URL and PLOY_DEV_AI_TOKEN manually.",
	].join("\n");
}

function runGit(args: string[], cwd: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});

	if (result.error) {
		const code =
			"code" in result.error && typeof result.error.code === "string"
				? result.error.code
				: undefined;
		const message = code
			? `${code}: ${result.error.message}`
			: result.error.message;
		throw new Error(message);
	}

	if (result.status !== 0) {
		throw new Error(
			(result.stderr || result.stdout || "git command failed").trim(),
		);
	}

	return result.stdout.trim();
}

function parseRepositoryFullName(remoteUrl: string): string | null {
	const normalized = remoteUrl.trim();
	const patterns = [
		/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/,
		/ssh:\/\/git@github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/,
	];

	for (const pattern of patterns) {
		const match = normalized.match(pattern);
		if (match?.[1]) {
			return match[1];
		}
	}

	return null;
}

async function readStoredConfig(): Promise<StoredCliConfig> {
	if (!existsSync(CONFIG_FILE)) {
		return {};
	}

	try {
		const content = await readFile(CONFIG_FILE, "utf8");
		return JSON.parse(content) as StoredCliConfig;
	} catch {
		return {};
	}
}

async function getAuthToken(): Promise<string | undefined> {
	const envToken = process.env.PLOY_API_TOKEN ?? process.env.PLOY_API_KEY;
	if (envToken) {
		return envToken;
	}

	const config = await readStoredConfig();
	if (!config.auth?.accessToken) {
		return undefined;
	}

	if (config.auth.expiresAt && new Date(config.auth.expiresAt) <= new Date()) {
		return undefined;
	}

	return config.auth.accessToken;
}

async function getApiUrl(): Promise<string> {
	if (process.env.PLOY_API_URL) {
		return process.env.PLOY_API_URL;
	}

	const config = await readStoredConfig();
	return config.apiUrl ?? DEFAULT_API_URL;
}

function resolveCheckoutMetadata(projectDir: string): {
	repositoryFullName: string;
	baseDirectory: string | null;
} {
	const gitRoot = runGit(["rev-parse", "--show-toplevel"], projectDir);
	const remoteUrl = runGit(["config", "--get", "remote.origin.url"], gitRoot);
	const repositoryFullName = parseRepositoryFullName(remoteUrl);

	if (!repositoryFullName) {
		throw new Error(
			`Could not resolve a GitHub repository from remote.origin.url: ${remoteUrl}`,
		);
	}

	const relativeDir = relative(gitRoot, projectDir).replace(/\\/g, "/");
	const baseDirectory =
		relativeDir === "" || relativeDir === "." ? null : relativeDir;

	return { repositoryFullName, baseDirectory };
}

export async function resolveDevAiBindings(
	projectDir: string,
	config: PloyConfig,
): Promise<Record<string, string>> {
	if (!config.ai) {
		return {};
	}

	if (process.env.PLOY_DEV_AI_URL && process.env.PLOY_DEV_AI_TOKEN) {
		return {
			PLOY_AI_URL: process.env.PLOY_DEV_AI_URL,
			PLOY_AI_TOKEN: process.env.PLOY_DEV_AI_TOKEN,
		};
	}

	const apiUrl = await getApiUrl();
	const authToken = await getAuthToken();
	if (!authToken) {
		throw new Error(formatAuthError(apiUrl));
	}

	const metadata = resolveCheckoutMetadata(projectDir);
	const requestBody: DevAiBindingRequest = process.env.PLOY_DEV_AI_PROJECT_ID
		? {
				projectId: process.env.PLOY_DEV_AI_PROJECT_ID,
			}
		: metadata;
	const response = await fetch(`${apiUrl}/projects/resolve-ai-binding`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${authToken}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(requestBody),
	});

	if (!response.ok) {
		let message = `Failed to resolve remote AI binding (${String(response.status)})`;
		try {
			const error = (await response.json()) as { message?: string };
			if (error.message) {
				message = error.message;
			}
		} catch {
			// Keep the fallback message when the response is not JSON.
		}

		if (response.status === 401) {
			throw new Error(formatAuthError(apiUrl));
		}

		throw new Error(formatProjectResolutionError(message, metadata));
	}

	const binding = (await response.json()) as DevAiBindingResponse;
	return {
		PLOY_AI_URL: binding.baseUrl,
		PLOY_AI_TOKEN: binding.token,
	};
}

export const __test__ = {
	formatAuthError,
	formatProjectResolutionError,
	getManualLoginUrl,
	parseRepositoryFullName,
};
