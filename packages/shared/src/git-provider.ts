export type GitProvider = "github" | "ploy";

export interface ProviderRepositoryLike {
	provider?: string | null;
	url?: string | null;
	fullName?: string | null;
}

/** Name of the git remote Ploy Git instructions and the CLI add by default. */
export const PLOY_REMOTE_NAME = "ploy";

export const PLOY_GIT_LABEL = "Ploy Git";

export function isPloyRepository(
	repository: ProviderRepositoryLike | null | undefined,
): boolean {
	return repository?.provider === "ploy";
}

/** Repositories without an explicit provider predate Ploy Git and are GitHub. */
export function isGitHubRepository(
	repository: ProviderRepositoryLike | null | undefined,
): boolean {
	return !!repository && !isPloyRepository(repository);
}

export function getProviderLabel(
	repository: ProviderRepositoryLike | null | undefined,
): string {
	return isPloyRepository(repository) ? PLOY_GIT_LABEL : "GitHub";
}

/** Browsable URL for a repository, or null when it has no web view. */
export function getRepositoryWebUrl(
	repository: ProviderRepositoryLike | null | undefined,
): string | null {
	if (!repository || isPloyRepository(repository)) {
		return null;
	}
	if (repository.url) {
		return repository.url;
	}
	return repository.fullName
		? `https://github.com/${repository.fullName}`
		: null;
}

export function getCommitUrl(
	repository: ProviderRepositoryLike | null | undefined,
	sha: string,
): string | null {
	const base = getRepositoryWebUrl(repository);
	return base ? `${base}/commit/${sha}` : null;
}

export function getPullRequestUrl(
	repository: ProviderRepositoryLike | null | undefined,
	prNumber: number,
): string | null {
	const base = getRepositoryWebUrl(repository);
	return base ? `${base}/pull/${String(prNumber)}` : null;
}

/** Strips `user:password@` from any http(s) URLs inside the text. */
export function redactUrlCredentials(text: string): string {
	return text.replace(/(https?:\/\/)[^@\s/]+@/gi, "$1***@");
}

/** Hides the credential part of a `https://user:token@host/path` remote. */
export function maskGitRemoteUrl(url: string): string {
	return url.replace(/^(https?:\/\/)([^@/]+)@/i, (_match, scheme: string) => {
		return `${scheme}••••••@`;
	});
}

export interface PloyPushCommands {
	addRemote: string;
	setUrl: string;
	push: string;
}

export function buildPloyPushCommands(
	remoteUrl: string,
	branch: string,
	remoteName: string = PLOY_REMOTE_NAME,
): PloyPushCommands {
	return {
		addRemote: `git remote add ${remoteName} ${remoteUrl}`,
		setUrl: `git remote set-url ${remoteName} ${remoteUrl}`,
		push: `git push -u ${remoteName} ${branch}`,
	};
}

export const DEFAULT_REMOTE_URL_TTL_SECONDS = 60 * 60;
export const MAX_REMOTE_URL_TTL_SECONDS = 30 * 24 * 60 * 60;

export const REMOTE_URL_TTL_PRESETS = [
	{ label: "1 hour", value: "1h", seconds: 60 * 60 },
	{ label: "24 hours", value: "24h", seconds: 24 * 60 * 60 },
	{ label: "30 days", value: "30d", seconds: MAX_REMOTE_URL_TTL_SECONDS },
] as const;

const TTL_UNITS: Record<string, number> = {
	s: 1,
	m: 60,
	h: 60 * 60,
	d: 24 * 60 * 60,
};

/**
 * Parses a duration such as `90s`, `15m`, `24h`, `30d` (or bare seconds) into
 * seconds. Returns null for malformed or non-positive input.
 */
export function parseTtl(input: string): number | null {
	const match = /^(\d+)\s*([smhd]?)$/i.exec(input.trim());
	if (!match) {
		return null;
	}
	const amount = Number.parseInt(match[1], 10);
	const unit = (match[2] || "s").toLowerCase();
	const seconds = amount * TTL_UNITS[unit];
	return seconds > 0 ? seconds : null;
}

const REPO_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/;

/** Ploy Git repository names: lowercase letters, digits, `.`, `_` and `-`. */
export function isValidRepoSlug(slug: string): boolean {
	return REPO_SLUG_PATTERN.test(slug) && !slug.includes("..");
}

/** Best-effort conversion of free text (e.g. a project name) into a repo slug. */
export function toRepoSlug(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "")
		.slice(0, 100);
}
