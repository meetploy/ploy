import { Resolver } from "node:dns/promises";

import { isDisposableEmailDomain } from "disposable-email-domains-js";

import {
	checkIpAbuse,
	describeAbuseReport,
	isAbusiveReport,
} from "@/utils/abuse-ip.js";

import { redisClient } from "@meetploy/cache";
import { db, getAuthBlockedEmailDomains, InvitationStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	SIGNUP_EMAIL_RESTRICTION_MESSAGES,
	signupEmailRestriction,
} from "@meetploy/shared";

import type { AbuseIpReport } from "@/utils/abuse-ip.js";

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

export type SignupBlockReason =
	| "plus_address_not_allowed"
	| "email_domain_blocked"
	| "email_domain_disposable"
	| "email_domain_no_mail"
	| "email_mail_host_disposable"
	| "ip_abusive";

export interface SignupBlock {
	status: 400 | 403;
	reason: SignupBlockReason;
	error: string;
	message: string;
}

/** What an email domain's DNS says about receiving mail. */
export type MailDomainVerdict = "ok" | "no_mail" | "disposable_mail_host";

export interface SignupGuardDeps {
	blockedDomains: () => Promise<readonly string[]>;
	hasPendingInvitation: (email: string) => Promise<boolean>;
	mailDomainVerdict: (
		domain: string,
		blockedDomains: readonly string[],
	) => Promise<MailDomainVerdict>;
	checkIpAbuse: (ip: string | null) => Promise<AbuseIpReport | null>;
}

const NO_MAIL_MESSAGE =
	"This email domain can't receive email. Use a different email address.";
const IP_BLOCKED_MESSAGE =
	"We couldn't create an account from this network. Try a different connection, or contact support if this keeps happening.";

/** Whether the address has a pending invitation to an organization. */
export async function hasPendingOrganizationInvitation(
	email: string,
): Promise<boolean> {
	const pendingInvitation = await db.query.organizationInvitation.findFirst({
		where: {
			// Invitation emails are stored lowercased
			email: email.trim().toLowerCase(),
			status: InvitationStatus.PENDING,
		},
		columns: { id: true },
	});

	return pendingInvitation !== undefined;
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

function emailDomain(email: string): string | null {
	const at = email.lastIndexOf("@");
	if (at <= 0 || at === email.length - 1) {
		return null;
	}
	return email
		.slice(at + 1)
		.trim()
		.toLowerCase()
		.replace(/\.$/, "");
}

/** The domain and each parent with at least two labels. */
function domainAndParents(domain: string): string[] {
	const labels = domain.toLowerCase().replace(/\.$/, "").split(".");
	const result: string[] = [];
	for (let index = 0; index < labels.length - 1; index++) {
		result.push(labels.slice(index).join("."));
	}
	return result;
}

/** Whether the domain or a parent of it is on the disposable-email list. */
export function isDisposableDomain(domain: string): boolean {
	return domainAndParents(domain).some((candidate) =>
		isDisposableEmailDomain(candidate),
	);
}

/** Whether a mail server belongs to a throwaway-inbox service. */
export function isDisposableMailHost(
	host: string,
	blockedDomains: readonly string[],
): boolean {
	const candidates = domainAndParents(host);
	const known = new Set([...DISPOSABLE_MAIL_HOSTS, ...blockedDomains]);
	return candidates.some(
		(candidate) => known.has(candidate) || isDisposableEmailDomain(candidate),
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
			MAIL_DOMAIN_CACHE_TTL_SECONDS,
		);
	} catch (error) {
		logger.warn("Signup mail domain cache write failed", { error });
	}
	return verdict;
}

const defaultDeps: SignupGuardDeps = {
	blockedDomains: cachedBlockedEmailDomains,
	hasPendingInvitation: hasPendingOrganizationInvitation,
	mailDomainVerdict: cachedMailDomainVerdict,
	checkIpAbuse,
};

function blockForEmail(email: string, blockedDomains: readonly string[]) {
	const restriction = signupEmailRestriction(email, {
		allowPlusAddresses: false,
		blockDisposableEmails: true,
		blockedDomains,
	});
	if (restriction) {
		return {
			reason: restriction,
			message: SIGNUP_EMAIL_RESTRICTION_MESSAGES[restriction],
		};
	}
	const domain = emailDomain(email);
	if (domain && isDisposableDomain(domain)) {
		return {
			reason: "email_domain_disposable" as const,
			message: SIGNUP_EMAIL_RESTRICTION_MESSAGES.email_domain_blocked,
		};
	}
	return null;
}

/**
 * Why a hosted dashboard sign-up must be refused, or null to let it through.
 * Checked in order of cost: the email rules, the domain's mail servers, then
 * the client IP's AbuseIPDB reputation. An address with a pending organization
 * invitation skips every check, since an existing member vouched for it.
 * Every lookup fails open.
 */
export async function checkSignupAllowed(
	input: { email: string | undefined; ip: string | null },
	deps: SignupGuardDeps = defaultDeps,
): Promise<SignupBlock | null> {
	const email = input.email?.trim().toLowerCase();
	if (!email) {
		return null;
	}
	const domain = emailDomain(email);

	let invited: boolean | undefined;
	const isInvited = async () => {
		invited ??= await deps.hasPendingInvitation(email).catch((error) => {
			logger.warn("Signup invitation lookup failed", { error });
			return false;
		});
		return invited;
	};
	const refuse = async (
		block: SignupBlock,
		details: Record<string, unknown> = {},
	): Promise<SignupBlock | null> => {
		if (await isInvited()) {
			return null;
		}
		logger.warn("Signup refused", {
			reason: block.reason,
			domain,
			ip: input.ip,
			...details,
		});
		return block;
	};

	const blockedDomains = await deps.blockedDomains().catch((error) => {
		logger.warn("Blocked email domains lookup failed", { error });
		return [] as readonly string[];
	});

	const emailBlock = blockForEmail(email, blockedDomains);
	if (emailBlock) {
		return await refuse({
			status: 400,
			error: "invalid_email",
			...emailBlock,
		});
	}

	if (domain) {
		const verdict = await deps
			.mailDomainVerdict(domain, blockedDomains)
			.catch(() => "ok" as const);
		if (verdict === "no_mail") {
			return await refuse({
				status: 400,
				error: "invalid_email",
				reason: "email_domain_no_mail",
				message: NO_MAIL_MESSAGE,
			});
		}
		if (verdict === "disposable_mail_host") {
			return await refuse({
				status: 400,
				error: "invalid_email",
				reason: "email_mail_host_disposable",
				message: SIGNUP_EMAIL_RESTRICTION_MESSAGES.email_domain_blocked,
			});
		}
	}

	const report = await deps.checkIpAbuse(input.ip).catch(() => null);
	if (isAbusiveReport(report)) {
		return await refuse(
			{
				status: 403,
				error: "signup_not_available",
				reason: "ip_abusive",
				message: IP_BLOCKED_MESSAGE,
			},
			{ abuse: describeAbuseReport(report) },
		);
	}

	return null;
}
