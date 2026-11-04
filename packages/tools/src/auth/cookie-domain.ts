import { deleteCookie } from "hono/cookie";
import { parse } from "tldts";

import type { AuthRuntime } from "./types.js";
import type { Context } from "hono";

/**
 * Domains Ploy itself serves (deployment and preview hosts, the dashboard,
 * ploy.email). A session cookie scoped to one of them, a subdomain or a parent
 * would be readable by every other tenant on it.
 */
const DEFAULT_PLATFORM_DOMAINS = [
	"ploy.app",
	"meetploy.app",
	"ploy.dev",
	"ploy.email",
	"ploy.localtest.me",
];

const MAX_DOMAIN_LENGTH = 253;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function platformCookieDomains(
	env: Record<string, string | undefined> = process.env,
): string[] {
	return [
		...new Set(
			[
				...DEFAULT_PLATFORM_DOMAINS,
				env.CUSTOM_DOMAIN,
				env.EMAIL_PLATFORM_DOMAIN,
				env.COOKIE_DOMAIN,
			]
				.filter((domain): domain is string => Boolean(domain))
				.map(normalizeCookieDomain),
		),
	].filter(Boolean);
}

/** Lowercase, without a leading or trailing dot. */
export function normalizeCookieDomain(raw: string): string {
	return raw.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
}

/** True when `host` is `domain` itself or one of its subdomains. */
export function isHostWithinDomain(host: string, domain: string): boolean {
	const normalized = host.toLowerCase();
	return normalized === domain || normalized.endsWith(`.${domain}`);
}

/**
 * A browser origin under the cookie domain, on the same scheme and port as
 * the request it is compared with.
 */
export function isOriginWithinCookieDomain(
	origin: string,
	cookieDomain: string,
	reference: string,
): boolean {
	try {
		const candidate = new URL(origin);
		const base = new URL(reference);
		return (
			candidate.origin === origin &&
			candidate.protocol === base.protocol &&
			candidate.port === base.port &&
			isHostWithinDomain(candidate.hostname, cookieDomain)
		);
	} catch {
		return false;
	}
}

/**
 * Why `domain` can never be a cookie domain, independent of who owns it: not
 * a hostname, an IP address, a public suffix (com, co.uk, github.io) or a
 * Ploy platform domain. Null when the shape is acceptable.
 */
export function cookieDomainShapeError(
	domain: string,
	platformDomains: string[],
): string | null {
	if (
		domain.length === 0 ||
		domain.length > MAX_DOMAIN_LENGTH ||
		!domain.split(".").every((label) => LABEL_PATTERN.test(label))
	) {
		return "Enter a domain such as example.com";
	}
	const parsed = parse(domain, { allowPrivateDomains: true });
	if (parsed.isIp) {
		return "IP addresses cannot share sessions";
	}
	if (!parsed.domain || !isHostWithinDomain(domain, parsed.domain)) {
		return `${domain} is a public suffix and cannot share sessions`;
	}
	const platform = platformDomains.find(
		(p) => isHostWithinDomain(domain, p) || isHostWithinDomain(p, domain),
	);
	if (platform) {
		return `${domain} overlaps the Ploy platform domain ${platform}`;
	}
	return null;
}

export interface CookieDomainCoverage {
	domain: string;
	verified: boolean;
	/** False for redirect-only domains, which never serve a deployment. */
	serving: boolean;
	projectId: string;
	organizationId: string | null;
}

export interface CookieDomainCheck {
	domain: string;
	projectId: string;
	organizationId: string;
	/** Every custom domain at or below `domain`, of any project. */
	covered: CookieDomainCoverage[];
	platformDomains: string[];
}

/**
 * Why a project may not scope its session cookie to `domain`, or null. The
 * domain must be a verified custom domain the project serves, or a parent of
 * one, and must not cover a verified custom domain of another organization.
 * Pending registrations do not establish foreign ownership.
 */
export function cookieDomainError(check: CookieDomainCheck): string | null {
	const shapeError = cookieDomainShapeError(
		check.domain,
		check.platformDomains,
	);
	if (shapeError) {
		return shapeError;
	}
	const foreign = check.covered.find(
		(entry) => entry.verified && entry.organizationId !== check.organizationId,
	);
	if (foreign) {
		return `${check.domain} also covers ${foreign.domain}, which belongs to another organization`;
	}
	const own = check.covered.some(
		(entry) =>
			entry.projectId === check.projectId && entry.verified && entry.serving,
	);
	return own
		? null
		: `${check.domain} must be a verified custom domain of this project, or a parent of one`;
}

/**
 * Cookie domains a project could choose: each verified custom domain it
 * serves and its parents down to the registrable domain.
 */
export function cookieDomainCandidates(
	hosts: string[],
	platformDomains: string[],
): string[] {
	const candidates = new Set<string>();
	for (const host of hosts) {
		const normalized = normalizeCookieDomain(host);
		const registrable = parse(normalized, { allowPrivateDomains: true }).domain;
		if (!registrable || !isHostWithinDomain(normalized, registrable)) {
			continue;
		}
		const labels = normalized.split(".");
		const depth = registrable.split(".").length;
		for (let start = 0; labels.length - start >= depth; start++) {
			const candidate = labels.slice(start).join(".");
			if (!cookieDomainShapeError(candidate, platformDomains)) {
				candidates.add(candidate);
			}
		}
	}
	return [...candidates].sort(
		(a, b) => a.split(".").length - b.split(".").length || a.localeCompare(b),
	);
}
/** The current scope, or an explicit signed-token scope when renewing an existing session. */
export function cookieScope(
	rt: Pick<AuthRuntime, "cookieDomain">,
	domain: string | null | undefined = rt.cookieDomain,
): { path: "/"; domain?: string } {
	return domain ? { path: "/", domain } : { path: "/" };
}
/** Expire both the request's shared cookie and its host-only predecessor. */
export function clearCookie(c: Context, rt: AuthRuntime, name: string): void {
	deleteCookie(c, name, { path: "/" });
	if (rt.cookieDomain) {
		deleteCookie(c, name, cookieScope(rt));
	}
}
/** A verified old token may identify a former scope the current host can still clear. */
export function clearPreviousCookieScope(
	c: Context,
	rt: AuthRuntime,
	name: string,
	domain: string | null | undefined,
): void {
	const host = rt.authBaseUrl ? new URL(rt.authBaseUrl).hostname : null;
	if (
		domain &&
		domain !== rt.cookieDomain &&
		host &&
		isHostWithinDomain(host, domain)
	) {
		deleteCookie(c, name, { path: "/", domain });
	}
}
