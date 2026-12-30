import { isReservedVariable } from "@meetploy/shared";

const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const ENVIRONMENT_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

export const DEPLOYMENT_LEASE_MS = 5 * 60 * 1000;

export interface GitHubRepositoryReference {
	owner: string;
	repository: string;
}

export function isDeploymentLeaseExpired(
	updatedAt: Date,
	now = new Date(),
): boolean {
	return now.getTime() - updatedAt.getTime() >= DEPLOYMENT_LEASE_MS;
}

export function isDefinitiveGitHubResponseError(
	status: number | null,
): boolean {
	return status !== null && status >= 400 && status < 500;
}

export function isGitHubAppAccessResponseError(status: number | null): boolean {
	return status === 401 || status === 403 || status === 404;
}

export function isDeployButtonAttemptExpired(
	attempt: {
		expiresAt: Date;
		status: string;
		repositoryId: string | null;
	},
	now = new Date(),
): boolean {
	return (
		attempt.expiresAt <= now &&
		attempt.status !== "completed" &&
		!attempt.repositoryId
	);
}

export function parseGitHubRepositoryUrl(
	value: string,
): GitHubRepositoryReference {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Repository URL is invalid");
	}

	if (
		url.protocol !== "https:" ||
		url.hostname.toLowerCase() !== "github.com" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error("Repository URL must be a public GitHub HTTPS URL");
	}

	const parts = url.pathname.split("/").filter(Boolean);
	if (parts.length !== 2) {
		throw new Error("Repository URL must point to a GitHub repository root");
	}

	const owner = parts[0];
	const repository = parts[1].replace(/\.git$/, "");
	if (
		!GITHUB_OWNER_PATTERN.test(owner) ||
		!GITHUB_REPOSITORY_PATTERN.test(repository) ||
		repository === "." ||
		repository === ".."
	) {
		throw new Error("Repository URL contains an invalid owner or repository");
	}

	return { owner, repository };
}

export function validateGitHubRepositoryName(value: string): string {
	const repository = value.trim();
	if (
		!GITHUB_REPOSITORY_PATTERN.test(repository) ||
		repository === "." ||
		repository === ".."
	) {
		throw new Error(
			"Repository name must contain only letters, numbers, dots, dashes, or underscores",
		);
	}
	return repository;
}

export function normalizeEnvironmentKeys(values: string[]): string[] {
	if (values.length > 20) {
		throw new Error("A deploy button can request at most 20 variables");
	}

	const keys: string[] = [];
	const seen = new Set<string>();
	for (const rawValue of values) {
		const key = rawValue.trim();
		if (!key) {
			continue;
		}
		if (!ENVIRONMENT_KEY_PATTERN.test(key)) {
			throw new Error(`Invalid environment variable key: ${key}`);
		}
		if (isReservedVariable(key)) {
			throw new Error(`${key} is set by Ploy and cannot be requested`);
		}
		if (!seen.has(key)) {
			seen.add(key);
			keys.push(key);
		}
	}

	return keys;
}

export function parseEnvironmentKeys(value?: string): string[] {
	return normalizeEnvironmentKeys(value?.split(",") ?? []);
}

export function validateEnvironmentLink(value?: string): string | null {
	if (!value) {
		return null;
	}

	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Environment documentation link is invalid");
	}

	if (url.protocol !== "https:" || url.username || url.password || url.hash) {
		throw new Error("Environment documentation link must use HTTPS");
	}

	return url.toString();
}

export function buildGitHubAppInstallUrl(options: {
	appName: string;
	attemptId: string;
	targetAccountId: number;
	repositoryId: number;
}): string {
	const url = new URL(
		`https://github.com/apps/${encodeURIComponent(options.appName)}/installations/new/permissions`,
	);
	url.searchParams.set("suggested_target_id", String(options.targetAccountId));
	url.searchParams.append("repository_ids[]", String(options.repositoryId));
	url.searchParams.set("state", options.attemptId);
	return url.toString();
}
