/**
 * GitHub user tokens expire after 8 hours and the builder refreshes them
 * itself, which needs the GitHub App's OAuth client credentials. Without them
 * every deployment of a user whose token expired since their last dashboard
 * visit failed with "No GitHub token found. Please reconnect your GitHub
 * account", although reconnecting doesn't help.
 */
export function missingGitHubOAuthConfig(
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	return ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"].filter(
		(name) => !env[name]?.trim(),
	);
}

/** Build log line explaining a token failure caused by builder config. */
export function describeGitHubTokenFailure(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const missing = missingGitHubOAuthConfig(env);
	if (missing.length > 0) {
		return `The GitHub token for this repository expired and the builder can't refresh it: ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not configured on the builder. This is a platform configuration problem; reconnecting GitHub only helps until the new token expires.`;
	}
	return "No GitHub token found. Please reconnect your GitHub account to continue deployments.";
}
