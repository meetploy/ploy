/**
 * Helpers for custom domains that redirect to another domain or URL instead of
 * serving a deployment (e.g. www.example.com -> example.com).
 *
 * This module must stay dependency-free: it is bundled into the workerd handler.
 */

/**
 * Redirect status code used for every domain-level redirect.
 *
 * 308 is permanent (cacheable, SEO-canonical) and, unlike 301, preserves the
 * request method and body instead of letting browsers rewrite POST to GET.
 */
export const REDIRECT_STATUS_CODE = 308;

/**
 * Normalize a user-supplied redirect target into an absolute http(s) URL.
 *
 * Accepts a bare hostname ("example.com"), a hostname with a path
 * ("example.com/docs") or a full URL. Bare inputs are assumed to be https.
 * Throws when the result is not a valid http(s) URL.
 */
export function normalizeRedirectTarget(input: string): string {
	const trimmed = input.trim();

	if (!trimmed) {
		throw new Error("Redirect target must not be empty");
	}

	// Reject inputs that carry a scheme we do not allow before prefixing, so
	// values like "javascript:alert(1)" never become "https://javascript:...".
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
	const hasKnownScheme =
		trimmed.startsWith("http://") || trimmed.startsWith("https://");

	if (schemeMatch && !hasKnownScheme) {
		throw new Error("Redirect target must use http:// or https://");
	}

	const withScheme = hasKnownScheme ? trimmed : `https://${trimmed}`;

	let parsed: URL;
	try {
		parsed = new URL(withScheme);
	} catch {
		throw new Error("Redirect target is not a valid URL");
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Redirect target must use http:// or https://");
	}

	if (!parsed.hostname) {
		throw new Error("Redirect target must include a hostname");
	}

	// Drop the hash: it is never sent to the server, so storing it is misleading.
	parsed.hash = "";

	// Normalize a bare origin to have no trailing slash so the stored value reads
	// as "https://example.com" rather than "https://example.com/".
	if (parsed.pathname === "/" && !parsed.search) {
		return parsed.origin;
	}

	return parsed.toString();
}

/**
 * Extract the hostname of a redirect target, for self-redirect and loop checks.
 * Returns null when the target cannot be parsed.
 */
export function getRedirectTargetHost(redirectTo: string): string | null {
	try {
		return new URL(normalizeRedirectTarget(redirectTo)).hostname.toLowerCase();
	} catch {
		return null;
	}
}

/**
 * Build the final `Location` value for an incoming request against a redirect
 * domain.
 *
 * Path and query are preserved: `www.example.com/blog?x=1` redirects to
 * `example.com/blog?x=1`. When the target itself has a path it acts as a
 * prefix, so a target of `https://example.com/legacy` turns `/blog` into
 * `/legacy/blog`. The incoming query string wins when present; otherwise the
 * target's own query is kept.
 */
export function buildRedirectUrl(
	redirectTo: string,
	requestPath: string,
	requestSearch: string,
): string {
	const target = new URL(normalizeRedirectTarget(redirectTo));

	const prefix = target.pathname.replace(/\/+$/, "");
	const suffix = requestPath.startsWith("/") ? requestPath : `/${requestPath}`;

	// A request for "/" adds nothing, so a target path is preserved verbatim.
	const path = suffix === "/" ? prefix || "/" : `${prefix}${suffix}`;

	const search = requestSearch || target.search;

	return `${target.origin}${path}${search}`;
}
