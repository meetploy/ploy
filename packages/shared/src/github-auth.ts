/**
 * Canonical message stored on a deployment when GitHub rejected our
 * credentials. The UI matches on this to offer a reconnect action.
 */
export const GITHUB_AUTH_ERROR_MESSAGE =
	"GitHub authentication failed. Reconnect your GitHub account or reinstall the GitHub App to continue deploying.";

const GITHUB_AUTH_ERROR_PATTERNS = [
	/bad credentials/i,
	/no github token/i,
	/github authentication failed/i,
	/requires authentication/i,
	/token (?:is |has )?(?:expired|revoked|invalid)/i,
];

/**
 * Whether an error message indicates GitHub rejected our credentials (HTTP
 * 401), which the user can resolve by re-authenticating.
 */
export function isGitHubAuthError(message?: string | null): boolean {
	if (!message) {
		return false;
	}

	return GITHUB_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}
