const IPV4_REGEX =
	/^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
const IPV6_REGEX =
	/^(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$|^::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{1,4}$|^[0-9a-fA-F]{1,4}::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}$|^(?:[0-9a-fA-F]{1,4}:){1,6}:$|^:(?::[0-9a-fA-F]{1,4}){1,7}$/;

export function isIpAddress(hostname: string): boolean {
	return IPV4_REGEX.test(hostname) || IPV6_REGEX.test(hostname);
}

export function shouldLogRequest(url: string): boolean {
	if (url.startsWith("http://internal")) {
		return false;
	}

	try {
		const parsedUrl = new URL(url);
		const hostname = parsedUrl.hostname;

		if (hostname === "localhost") {
			return false;
		}

		if (isIpAddress(hostname)) {
			return false;
		}

		return true;
	} catch {
		return false;
	}
}

export function getUiUrl(logger?: { warn: (message: string) => void }): string {
	const uiUrl = process.env.UI_URL;
	if (!uiUrl) {
		logger?.warn("UI_URL environment variable is not set, using fallback");
		return "http://localhost:3002";
	}
	try {
		const validatedUrl = new URL(uiUrl);
		return validatedUrl.origin;
	} catch (err) {
		logger?.warn(
			`Invalid UI_URL environment variable: ${err instanceof Error ? err.message : String(err)}. Using fallback.`,
		);
		return "http://localhost:3002";
	}
}

// Maximum length for the subdomain label (DNS limit is 63)
export const MAX_SUBDOMAIN_LABEL_LENGTH = 63;
// Separator used between base deployment URL and branch name
export const BRANCH_SEPARATOR = "---";
// Default maximum branch length when baseDeploymentUrl is not known
const DEFAULT_MAX_BRANCH_LENGTH = 50;

export function sanitizeBranchForUrl(
	branch: string,
	maxLength = DEFAULT_MAX_BRANCH_LENGTH,
): string {
	let sanitized = branch
		.replace(/[^a-zA-Z0-9._-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");

	// Truncate if too long, ensuring we don't cut in the middle of a word if possible
	if (sanitized.length > maxLength) {
		sanitized = sanitized.substring(0, maxLength);
		// Remove trailing hyphens that may result from truncation
		sanitized = sanitized.replace(/-+$/g, "");
	}

	return sanitized;
}

export function isValidUrlSafeBranch(branchName: string): boolean {
	return /^[a-zA-Z0-9._-]+$/.test(branchName);
}

/**
 * Calculate the maximum allowed length for a branch name given the base deployment URL.
 * This ensures the full subdomain (baseUrl---branch) stays under 63 characters.
 */
export function getMaxBranchLength(baseDeploymentUrl: string): number {
	return Math.max(
		1,
		MAX_SUBDOMAIN_LABEL_LENGTH -
			baseDeploymentUrl.length -
			BRANCH_SEPARATOR.length,
	);
}

export interface PloyUrls {
	shaUrl: string;
	branchUrl: string;
	liveUrl: string;
	url: string;
	branch: string;
	commit: string;
}

/**
 * `access` decides the recommended URL of the live branch: once branch URLs
 * need a sign-in, the live site must not send its visitors, webhooks or its own
 * requests to its branch URL.
 */
export function constructPloyUrls(
	baseDeploymentUrl: string,
	commitSha: string,
	branch: string,
	customDomainSuffix: string,
	customDomain?: string | null,
	access?: {
		deploymentProtection?: "none" | "previews" | "all";
		defaultBranch?: string;
	},
): PloyUrls {
	const protocol =
		process.env.NODE_ENV === "production" ? "https://" : "http://";
	const shortCommitSha = commitSha.substring(0, 7);

	// Calculate max branch length to ensure subdomain stays under 63 chars
	const maxBranchLength = getMaxBranchLength(baseDeploymentUrl);
	const sanitizedBranch = sanitizeBranchForUrl(branch, maxBranchLength);

	const shaUrl = `${protocol}${baseDeploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
	const branchUrl = `${protocol}${baseDeploymentUrl}---${sanitizedBranch}.${customDomainSuffix}`;
	const baseUrl = `${protocol}${baseDeploymentUrl}.${customDomainSuffix}`;

	// liveUrl is the production URL (custom domain or base URL without branch)
	const liveUrl = customDomain ? `${protocol}${customDomain}` : baseUrl;
	const isLiveWithPrivateBranchUrl =
		(access?.deploymentProtection ?? "none") !== "none" &&
		branch === access?.defaultBranch;
	// url is the recommended URL for this deployment (custom domain if available, otherwise branch URL)
	const url = customDomain || isLiveWithPrivateBranchUrl ? liveUrl : branchUrl;

	return {
		shaUrl,
		branchUrl,
		liveUrl,
		url,
		branch,
		commit: commitSha,
	};
}

/**
 * Substitutes $PLOY_* variables in environment variable values.
 * Supported variables: $PLOY_URL, $PLOY_SHA_URL, $PLOY_BRANCH_URL, $PLOY_LIVE_URL, $PLOY_BRANCH, $PLOY_COMMIT
 *
 * @example
 * // User sets NEXT_PUBLIC_BASE_URL = "$PLOY_URL"
 * // After substitution: NEXT_PUBLIC_BASE_URL = "https://myapp---main.ploy.app"
 */
export function substituteEnvVars(
	userEnvVars: Record<string, string>,
	ployUrls: PloyUrls,
): Record<string, string> {
	const substitutions: Record<string, string> = {
		$PLOY_URL: ployUrls.url,
		$PLOY_SHA_URL: ployUrls.shaUrl,
		$PLOY_BRANCH_URL: ployUrls.branchUrl,
		$PLOY_LIVE_URL: ployUrls.liveUrl,
		$PLOY_BRANCH: ployUrls.branch,
		$PLOY_COMMIT: ployUrls.commit,
	};

	const result: Record<string, string> = {};

	for (const [key, value] of Object.entries(userEnvVars)) {
		let substitutedValue = value;
		for (const [placeholder, replacement] of Object.entries(substitutions)) {
			substitutedValue = substitutedValue.replaceAll(placeholder, replacement);
		}
		result[key] = substitutedValue;
	}

	return result;
}
