import { GitStorage } from "@pierre/storage";

export { redactUrlCredentials } from "@meetploy/shared";

export function isCodeStorageConfigured(): boolean {
	return !!(process.env.PIERRE_ORG && process.env.PIERRE_PRIVATE_KEY);
}

/**
 * Development backend: bare repositories on the local disk, served by the API
 * over smart HTTP. Only used when the hosted backend is not configured.
 */
export function isLocalGitConfigured(): boolean {
	return !isCodeStorageConfigured() && !!process.env.PLOY_GIT_LOCAL_DIR;
}

/** Whether Ploy Git repositories can be created and pushed to. */
export function isPloyGitEnabled(): boolean {
	return isCodeStorageConfigured() || isLocalGitConfigured();
}

/** Ploy Git repositories mirroring GitHub need an App on the storage side. */
export function isGitHubSyncEnabled(): boolean {
	return (
		isCodeStorageConfigured() &&
		process.env.PIERRE_GITHUB_SYNC_ENABLED === "true"
	);
}

export function getCodeStorage(): GitStorage {
	const name = process.env.PIERRE_ORG;
	const key = process.env.PIERRE_PRIVATE_KEY;
	if (!name || !key) {
		throw new Error("Ploy Git is not configured");
	}
	return new GitStorage({
		name,
		key: key.replace(/\\n/g, "\n"),
		...(process.env.PIERRE_API_BASE_URL
			? { apiBaseUrl: process.env.PIERRE_API_BASE_URL }
			: {}),
		...(process.env.PIERRE_STORAGE_BASE_URL
			? { storageBaseUrl: process.env.PIERRE_STORAGE_BASE_URL }
			: {}),
	});
}

export function buildStorageRepoId(organizationId: string, slug: string) {
	return `${organizationId}/${slug}`;
}

export interface GitCredentials {
	/** Remote URL without credentials. */
	cloneUrl: string;
	username: string;
	token: string;
}

/** Splits `https://user:token@host/path` into a plain URL and its credentials. */
export function splitAuthenticatedUrl(url: string): GitCredentials {
	const parsed = new URL(url);
	const username = decodeURIComponent(parsed.username) || "x-access-token";
	const token = decodeURIComponent(parsed.password);
	parsed.username = "";
	parsed.password = "";
	return { cloneUrl: parsed.toString(), username, token };
}

/** Inverse of {@link splitAuthenticatedUrl}. */
export function joinAuthenticatedUrl(credentials: GitCredentials): string {
	const parsed = new URL(credentials.cloneUrl);
	parsed.username = encodeURIComponent(credentials.username);
	parsed.password = encodeURIComponent(credentials.token);
	return parsed.toString();
}
