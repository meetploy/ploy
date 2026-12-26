import { Resolver } from "node:dns/promises";

import { isDisposableEmailDomain } from "disposable-email-domains-js";

import { redisClient } from "@meetploy/cache";
import { getAuthBlockedEmailDomains } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { cacheSeconds } from "./cache-seconds.js";

/**
 * Throwaway-inbox domains the disposable-email list does not know yet,
 * refused like any disposable domain, subdomains included.
 */
export const EXTRA_DISPOSABLE_DOMAINS: readonly string[] = ["euploading.com"];

/**
 * Mail servers of throwaway-inbox services. They rotate through fresh domains
 * that no blocklist knows yet, but keep receiving on the same hosts. Matched
 * against each MX host and its parent domains.
 */
export const DISPOSABLE_MAIL_HOSTS: readonly string[] = [
	"smtp.is",
	"mailinator.com",
	"guerrillamail.com",
	"yopmail.com",
	"maildrop.cc",
];

/** What an email domain's DNS says about receiving mail. */
export type MailDomainVerdict = "ok" | "no_mail" | "disposable_mail_host";

/** The domain and each parent with at least two labels. */
function domainAndParents(domain: string): string[] {
	const labels = domain.trim().toLowerCase().replace(/\.$/, "").split(".");
	const result: string[] = [];
	for (let index = 0; index < labels.length - 1; index++) {
		result.push(labels.slice(index).join("."));
	}
	return result;
}

/** Whether the domain or a parent of it is a known disposable-email domain. */
export function isDisposableDomain(domain: string): boolean {
	return domainAndParents(domain).some(
		(candidate) =>
			EXTRA_DISPOSABLE_DOMAINS.includes(candidate) ||
			isDisposableEmailDomain(candidate),
	);
}

/** Whether a mail server belongs to a throwaway-inbox service. */
export function isDisposableMailHost(
	host: string,
	blockedDomains: readonly string[],
): boolean {
	const known = new Set([...DISPOSABLE_MAIL_HOSTS, ...blockedDomains]);
	return (
		domainAndParents(host).some((candidate) => known.has(candidate)) ||
		isDisposableDomain(host)
	);
}

export interface MailResolver {
	resolveMx: (domain: string) => Promise<{ exchange: string }[]>;
	resolve4: (domain: string) => Promise<string[]>;
	resolve6: (domain: string) => Promise<string[]>;
}

const DNS_TIMEOUT_MS = 3000;
const MAIL_DOMAIN_CACHE_TTL_SECONDS = 60 * 60;

/** Errors meaning the name has no such records, as opposed to a DNS outage. */
function isMissingRecord(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENODATA" || code === "ENOTFOUND";
}

async function hasAddressRecord(
	resolver: MailResolver,
	domain: string,
): Promise<boolean> {
	const results = await Promise.allSettled([
		resolver.resolve4(domain),
		resolver.resolve6(domain),
	]);
	if (results.some((r) => r.status === "fulfilled" && r.value.length > 0)) {
		return true;
	}
	const failure = results.find(
		(r) => r.status === "rejected" && !isMissingRecord(r.reason),
	);
	if (failure) {
		throw (failure as PromiseRejectedResult).reason;
	}
	return false;
}

/**
 * Whether mail to the domain can be delivered, and to whom. A domain with a
 * null MX (RFC 7505, e.g. example.com), or with neither MX nor address
 * records, cannot receive mail. DNS failures throw so callers can fail open.
 */
export async function resolveMailDomainVerdict(
	domain: string,
	blockedDomains: readonly string[],
	resolver: MailResolver,
): Promise<MailDomainVerdict> {
	let exchanges: string[];
	try {
		const records = await resolver.resolveMx(domain);
		exchanges = records
			.map((record) => record.exchange.trim().replace(/\.$/, ""))
			.filter((exchange) => exchange.length > 0);
		if (records.length > 0 && exchanges.length === 0) {
			return "no_mail";
		}
	} catch (error) {
		if (!isMissingRecord(error)) {
			throw error;
		}
		exchanges = [];
	}

	if (exchanges.length === 0) {
		// Without MX records mail goes to the domain's own address (RFC 5321).
		return (await hasAddressRecord(resolver, domain)) ? "ok" : "no_mail";
	}

	return exchanges.some((exchange) =>
		isDisposableMailHost(exchange, blockedDomains),
	)
		? "disposable_mail_host"
		: "ok";
}

let defaultResolver: Resolver | null = null;

function getDefaultResolver(): MailResolver {
	defaultResolver ??= new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
	return defaultResolver;
}

/**
 * {@link resolveMailDomainVerdict} with the system resolver, cached in Redis
 * for an hour. Lookups that fail or time out count as deliverable.
 */
export async function cachedMailDomainVerdict(
	domain: string,
	blockedDomains: readonly string[],
): Promise<MailDomainVerdict> {
	const cacheKey = `signup_mail_domain:${domain}`;
	try {
		const cached = await redisClient.get(cacheKey);
		if (
			cached === "ok" ||
			cached === "no_mail" ||
			cached === "disposable_mail_host"
		) {
			return cached;
		}
	} catch (error) {
		logger.warn("Signup mail domain cache read failed", { error });
	}

	let verdict: MailDomainVerdict;
	try {
		let timer: NodeJS.Timeout | undefined;
		verdict = await Promise.race([
			resolveMailDomainVerdict(domain, blockedDomains, getDefaultResolver()),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Mail domain lookup timed out")),
					DNS_TIMEOUT_MS,
				);
			}),
		]).finally(() => clearTimeout(timer));
	} catch (error) {
		logger.warn("Signup mail domain lookup failed", { domain, error });
		return "ok";
	}

	try {
		await redisClient.set(
			cacheKey,
			verdict,
			"EX",
			cacheSeconds(MAIL_DOMAIN_CACHE_TTL_SECONDS),
		);
	} catch (error) {
		logger.warn("Signup mail domain cache write failed", { error });
	}
	return verdict;
}

/** Admin edits reach sign-ups within this long. */
const BLOCKED_EMAIL_DOMAINS_TTL_MS = 60_000;
let blockedEmailDomainsCache: {
	value: Promise<readonly string[]>;
	expiresAt: number;
} | null = null;

/** The platform's blocked registration domains, cached briefly per process. */
export function cachedBlockedEmailDomains(): Promise<readonly string[]> {
	const now = Date.now();
	if (!blockedEmailDomainsCache || blockedEmailDomainsCache.expiresAt <= now) {
		const value = getAuthBlockedEmailDomains();
		blockedEmailDomainsCache = {
			value,
			expiresAt: now + BLOCKED_EMAIL_DOMAINS_TTL_MS,
		};
		// A failed read must not be served for the rest of the window.
		value.catch(() => {
			if (blockedEmailDomainsCache?.value === value) {
				blockedEmailDomainsCache = null;
			}
		});
	}
	return blockedEmailDomainsCache.value;
}

/**
 * Whether an email domain is disposable: on a known throwaway list, or
 * receiving mail on a throwaway-inbox service's servers. Never throws; a
 * failed lookup counts as not disposable.
 */
export async function isDisposableEmailDomainOrMailHost(
	domain: string,
	blockedDomains: readonly string[],
): Promise<boolean> {
	if (isDisposableDomain(domain)) {
		return true;
	}
	const verdict = await cachedMailDomainVerdict(domain, blockedDomains).catch(
		() => "ok" as const,
	);
	return verdict === "disposable_mail_host";
}
