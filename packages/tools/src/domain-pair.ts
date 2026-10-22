import { parse } from "tldts";

/**
 * Helpers for reasoning about the apex/www pair of a hostname, backed by the
 * public suffix list so that multi-part TLDs (example.co.uk) are handled
 * correctly rather than by counting dots.
 *
 * Node-only: `tldts` bundles the public suffix list and is far too heavy for
 * `@meetploy/shared`, which is bundled into the workerd handler.
 */

export interface DomainPair {
	/** The registrable domain, e.g. "example.com". */
	apex: string;
	/** The www form, e.g. "www.example.com". */
	www: string;
	/** Which half of the pair the caller supplied. */
	given: "apex" | "www";
}

function normalizeHost(host: string): string {
	return host.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * True when `host` is exactly its own registrable domain — "example.com" and
 * "example.co.uk" are apexes, "www.example.com" and "api.example.com" are not.
 */
export function isApexDomain(host: string): boolean {
	const normalized = normalizeHost(host);
	if (!normalized) {
		return false;
	}
	const parsed = parse(normalized);
	return parsed.domain !== null && parsed.domain === normalized;
}

/**
 * Given a hostname, return the apex/www pair it belongs to, or null when the
 * hostname is neither an apex nor the www of one.
 *
 * "example.com"      -> { apex: "example.com", www: "www.example.com", given: "apex" }
 * "www.example.com"  -> { apex: "example.com", www: "www.example.com", given: "www" }
 * "api.example.com"  -> null
 */
export function getPairCandidate(host: string): DomainPair | null {
	const normalized = normalizeHost(host);
	if (!normalized) {
		return null;
	}

	if (isApexDomain(normalized)) {
		return {
			apex: normalized,
			www: `www.${normalized}`,
			given: "apex",
		};
	}

	if (normalized.startsWith("www.")) {
		const apex = normalized.slice("www.".length);
		if (isApexDomain(apex)) {
			return {
				apex,
				www: normalized,
				given: "www",
			};
		}
	}

	return null;
}
