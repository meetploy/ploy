export type SourceProviderChoice = "github" | "ploy";

export const SOURCE_PROVIDER_COOKIE_NAME = "ploy_source_provider";
export const SOURCE_PROVIDER_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export function parseSourceProvider(
	value: string | null | undefined,
): SourceProviderChoice | null {
	return value === "github" || value === "ploy" ? value : null;
}

/**
 * The source the new-project flow opens with: the last one used, else Ploy
 * Git for users without GitHub, else GitHub.
 */
export function resolveDefaultSourceProvider({
	cookie,
	hasGitHubAccount,
	codeStorageEnabled,
}: {
	cookie: string | null | undefined;
	hasGitHubAccount: boolean;
	codeStorageEnabled: boolean;
}): SourceProviderChoice {
	if (!codeStorageEnabled) {
		return "github";
	}
	const remembered = parseSourceProvider(cookie);
	if (remembered) {
		return remembered;
	}
	return hasGitHubAccount ? "github" : "ploy";
}
