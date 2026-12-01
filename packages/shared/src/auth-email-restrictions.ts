/**
 * Sign-up email restrictions for Ploy Auth: per-project switches for plus
 * addresses and disposable domains, plus the platform-wide list of blocked
 * registration domains admins manage.
 */

/** `system_setting` row holding the blocked registration domains. */
export const AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID =
	"auth_blocked_email_domains";

export const AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS = {
	/** Longest domain name DNS allows. */
	length: 253,
	count: 10_000,
	/** Domains one project may block on top of the platform's list. */
	projectCount: 1_000,
} as const;

/**
 * Starter list of the blocked registration domains: email forwarding aliases
 * and well-known disposable inbox providers. Admins edit the stored copy; this
 * is used until one is stored.
 */
export const DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS: readonly string[] = [
	"10minutemail.com",
	"10minutemail.net",
	"1secmail.com",
	"1secmail.net",
	"1secmail.org",
	"33mail.com",
	"burnermail.io",
	"discard.email",
	"dispostable.com",
	"duck.com",
	"emailondeck.com",
	"fakeinbox.com",
	"getairmail.com",
	"getnada.com",
	"grr.la",
	"guerrillamail.biz",
	"guerrillamail.com",
	"guerrillamail.de",
	"guerrillamail.info",
	"guerrillamail.net",
	"guerrillamail.org",
	"guerrillamailblock.com",
	"harakirimail.com",
	"inboxkitten.com",
	"mailcatch.com",
	"maildrop.cc",
	"mailinator.com",
	"mailnesia.com",
	"mailpoof.com",
	"mailsac.com",
	"mintemail.com",
	"moakt.com",
	"mohmal.com",
	"mytemp.email",
	"sharklasers.com",
	"spamgourmet.com",
	"temp-mail.io",
	"temp-mail.org",
	"tempmailo.com",
	"tempr.email",
	"throwawaymail.com",
	"tmpmail.org",
	"trashmail.com",
	"trashmail.de",
	"yopmail.com",
	"yopmail.fr",
	"yopmail.net",
];

const DOMAIN_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const TOP_LEVEL_LABEL = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export type BlockedEmailDomainResult =
	| { ok: true; domain: string }
	| { ok: false; error: string };

/**
 * Normalize an admin-entered domain: trimmed, lowercased, without a leading
 * `@` or trailing dot, internationalized names in punycode. Refuses anything
 * that is not a registrable host name with at least two labels.
 */
export function normalizeBlockedEmailDomain(
	input: string,
): BlockedEmailDomainResult {
	let domain = input.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
	if (domain.length === 0) {
		return { ok: false, error: "Enter a domain" };
	}
	if (/[^\x21-\x7e]/.test(domain)) {
		if (/[\s/?#@:\\%]/.test(domain)) {
			return { ok: false, error: `"${input.trim()}" is not a valid domain` };
		}
		try {
			domain = new URL(`http://${domain}`).hostname;
		} catch {
			return { ok: false, error: `"${input.trim()}" is not a valid domain` };
		}
	}
	if (domain.length > AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.length) {
		return { ok: false, error: "Domains are at most 253 characters long" };
	}
	const labels = domain.split(".");
	const topLevel = labels[labels.length - 1] ?? "";
	if (
		labels.length < 2 ||
		!labels.every((label) => DOMAIN_LABEL.test(label)) ||
		!TOP_LEVEL_LABEL.test(topLevel)
	) {
		return { ok: false, error: `"${input.trim()}" is not a valid domain` };
	}
	return { ok: true, domain };
}

/** Valid stored domains, normalized, deduplicated and sorted. */
export function sanitizeBlockedEmailDomains(
	domains: readonly unknown[],
): string[] {
	const result = new Set<string>();
	for (const value of domains) {
		if (typeof value !== "string") {
			continue;
		}
		const normalized = normalizeBlockedEmailDomain(value);
		if (normalized.ok) {
			result.add(normalized.domain);
		}
	}
	return [...result].sort();
}

/**
 * Domains typed or pasted into a list, split on commas, semicolons and
 * whitespace, normalized and deduplicated, with an error for each invalid one.
 */
export function parseBlockedEmailDomainInput(value: string): {
	domains: string[];
	errors: string[];
} {
	const domains = new Set<string>();
	const errors: string[] = [];
	for (const entry of value.split(/[\s,;]+/).filter(Boolean)) {
		const result = normalizeBlockedEmailDomain(entry);
		if (result.ok) {
			domains.add(result.domain);
		} else {
			errors.push(result.error);
		}
	}
	return { domains: [...domains], errors };
}

/**
 * The blocked domains stored as a JSON array, or null when the value is
 * missing or unreadable so callers can fall back to the defaults.
 */
export function parseBlockedEmailDomains(
	value: string | null | undefined,
): string[] | null {
	if (value === null || value === undefined) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? sanitizeBlockedEmailDomains(parsed) : null;
	} catch {
		return null;
	}
}

function splitEmail(email: string): { local: string; domain: string } | null {
	const at = email.lastIndexOf("@");
	if (at <= 0 || at === email.length - 1) {
		return null;
	}
	return {
		local: email.slice(0, at),
		domain: email
			.slice(at + 1)
			.trim()
			.toLowerCase()
			.replace(/\.$/, ""),
	};
}

/** The address's domain, lowercased and without a trailing dot. */
export function emailAddressDomain(email: string): string | null {
	return splitEmail(email)?.domain ?? null;
}

/** Whether the address uses sub-addressing, e.g. `name+tag@example.com`. */
export function isPlusAddress(email: string): boolean {
	return splitEmail(email)?.local.includes("+") ?? false;
}

/**
 * The blocked domain the address belongs to: the domain itself or a parent of
 * it, compared case-insensitively. Null when it is not blocked.
 */
export function findBlockedEmailDomain(
	email: string,
	blockedDomains: Iterable<string>,
): string | null {
	const parts = splitEmail(email);
	if (!parts) {
		return null;
	}
	const blocked = new Set(
		[...blockedDomains].map((domain) => domain.toLowerCase()),
	);
	const labels = parts.domain.split(".");
	for (let index = 0; index < labels.length - 1; index++) {
		const candidate = labels.slice(index).join(".");
		if (blocked.has(candidate)) {
			return candidate;
		}
	}
	return null;
}

export type SignupEmailRestriction =
	| "plus_address_not_allowed"
	| "email_domain_blocked";

export const SIGNUP_EMAIL_RESTRICTION_MESSAGES: Record<
	SignupEmailRestriction,
	string
> = {
	plus_address_not_allowed:
		"Email addresses with a plus sign (+) can't be used to sign up. Use your address without the +tag.",
	email_domain_blocked:
		"Sign-ups from this email provider aren't allowed. Use a different email address.",
};

export const AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS = {
	/** Longest email address SMTP allows. */
	length: 254,
	count: 1_000,
} as const;

export type AllowedSignupEmailResult =
	| { ok: true; entry: string }
	| { ok: false; error: string };

/**
 * Normalize an entry of a project's allowed sign-up emails: an exact address
 * (`jane@example.com`) or a whole domain (`@example.com`), lowercased.
 */
export function normalizeAllowedSignupEmail(
	input: string,
): AllowedSignupEmailResult {
	const value = input.trim().toLowerCase();
	const invalid = {
		ok: false as const,
		error: `"${input.trim()}" is not an email address or @domain`,
	};
	if (value.length === 0) {
		return { ok: false, error: "Enter an email address or @domain" };
	}
	if (value.length > AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS.length) {
		return {
			ok: false,
			error: "Entries are at most 254 characters long",
		};
	}
	const at = value.lastIndexOf("@");
	const local = value.slice(0, at);
	if (at < 0 || /[\s<>()[\],;:"\\]/.test(local) || local.includes("@")) {
		return invalid;
	}
	const domain = normalizeBlockedEmailDomain(value.slice(at + 1));
	if (!domain.ok) {
		return invalid;
	}
	return { ok: true, entry: `${local}@${domain.domain}` };
}

/**
 * Allowed sign-up emails typed or pasted into a list, split on commas,
 * semicolons and whitespace, normalized and deduplicated, with an error for
 * each invalid one.
 */
export function parseAllowedSignupEmailInput(value: string): {
	entries: string[];
	errors: string[];
} {
	const entries = new Set<string>();
	const errors: string[] = [];
	for (const item of value.split(/[\s,;]+/).filter(Boolean)) {
		const result = normalizeAllowedSignupEmail(item);
		if (result.ok) {
			entries.add(result.entry);
		} else {
			errors.push(result.error);
		}
	}
	return { entries: [...entries], errors };
}

/**
 * Whether the address is on a project's allowed sign-up emails, as itself or
 * through an `@domain` entry for exactly its domain.
 */
export function isAllowedSignupEmail(
	email: string,
	allowed: Iterable<string> | null | undefined,
): boolean {
	if (!allowed) {
		return false;
	}
	const entries = new Set([...allowed].map((entry) => entry.toLowerCase()));
	if (entries.size === 0) {
		return false;
	}
	const address = email.trim().toLowerCase();
	const domain = emailAddressDomain(address);
	return entries.has(address) || (domain !== null && entries.has(`@${domain}`));
}

/** Refusal of a sign-up from a client IP with an abusive reputation. */
export const SIGNUP_IP_BLOCKED_MESSAGE =
	"We couldn't create an account from this network. Try a different connection, or contact support if this keeps happening.";

/**
 * Why a new account may not register with this address, or null when it may.
 * Existing accounts are never checked, so they can still sign in.
 */
export function signupEmailRestriction(
	email: string,
	options: {
		allowPlusAddresses: boolean;
		blockDisposableEmails: boolean;
		blockedDomains: Iterable<string>;
	},
): SignupEmailRestriction | null {
	if (!options.allowPlusAddresses && isPlusAddress(email)) {
		return "plus_address_not_allowed";
	}
	if (
		options.blockDisposableEmails &&
		findBlockedEmailDomain(email, options.blockedDomains) !== null
	) {
		return "email_domain_blocked";
	}
	return null;
}
