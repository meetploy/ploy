import { EmailDmarcPolicy } from "@meetploy/db";

import type { EmailDmarcSender } from "@meetploy/db";

export type DmarcPolicy = "none" | "quarantine" | "reject";

/** A record of the email domain's Ploy DNS zone. */
export interface DmarcZoneRecord {
	/** Fully qualified, without a trailing dot. */
	name: string;
	type: string;
	content: string;
	/** Written by Ploy Email for one of the organization's email domains. */
	ployEmail: boolean;
}

export interface DmarcSenderInput {
	domain: string;
	dkimTokens: string[];
	mailFromDomain: string | null;
	/** The ploy.email domain; SPF may include it. */
	platformDomain: string;
	records: DmarcZoneRecord[];
}

export interface MailService {
	name: string;
	/** Hosts (and their subdomains) only the service uses. */
	hosts: string[];
	/** DKIM selectors the service publishes. */
	selectors: string[];
}

/** Services that send mail as a customer's domain, recognized by host or DKIM selector. */
export const MAIL_SERVICES: MailService[] = [
	{
		name: "Google Workspace",
		hosts: ["google.com", "googlemail.com", "gappssmtp.com"],
		selectors: ["google"],
	},
	{
		name: "Microsoft 365",
		hosts: ["outlook.com", "onmicrosoft.com", "office365.com"],
		selectors: ["selector1", "selector2"],
	},
	{
		name: "Resend",
		hosts: ["resend.com", "resend.dev"],
		selectors: ["resend"],
	},
	{
		name: "SendGrid",
		hosts: ["sendgrid.net", "sendgrid.com"],
		selectors: ["s1", "s2"],
	},
	{
		name: "Mailgun",
		hosts: ["mailgun.org", "mailgun.com", "mailgun.net"],
		selectors: [],
	},
	{ name: "Postmark", hosts: ["mtasv.net", "postmarkapp.com"], selectors: [] },
	{
		name: "Brevo",
		hosts: ["brevo.com", "sendinblue.com"],
		selectors: ["brevo1", "brevo2"],
	},
	{
		name: "Mailchimp",
		hosts: ["mcsv.net", "mandrillapp.com", "mcdlv.net"],
		selectors: ["k2", "k3"],
	},
	{ name: "Mailjet", hosts: ["mailjet.com"], selectors: ["mailjet"] },
	{ name: "SparkPost", hosts: ["sparkpostmail.com"], selectors: [] },
	{
		name: "HubSpot",
		hosts: ["hubspotemail.net", "hubspot.net"],
		selectors: ["hs1", "hs2"],
	},
	{
		name: "Zendesk",
		hosts: ["zendesk.com"],
		selectors: ["zendesk1", "zendesk2"],
	},
	{ name: "Klaviyo", hosts: ["klaviyomail.com"], selectors: ["kl", "kl2"] },
	{
		name: "Zoho Mail",
		hosts: ["zoho.com", "zoho.eu", "zohomail.com"],
		selectors: ["zmail"],
	},
	{
		name: "Fastmail",
		hosts: ["messagingengine.com", "fastmail.com"],
		selectors: ["fm1", "fm2", "fm3"],
	},
	{
		name: "Proton Mail",
		hosts: ["protonmail.ch", "proton.me"],
		selectors: ["protonmail", "protonmail2", "protonmail3"],
	},
	{ name: "iCloud Mail", hosts: ["icloud.com"], selectors: ["sig1"] },
	{ name: "Amazon SES", hosts: ["amazonses.com"], selectors: [] },
];

const SES_HOST = "amazonses.com";
const PLOY_INBOUND_MX = /^inbound-smtp\.[a-z0-9-]+\.amazonaws\.com$/;
const AUTHORIZING_MECHANISMS = new Set([
	"include",
	"a",
	"mx",
	"ip4",
	"ip6",
	"ptr",
	"exists",
]);

function normalizeHost(host: string): string {
	return host.trim().toLowerCase().replace(/\.$/, "");
}

function isWithin(name: string, domain: string): boolean {
	return name === domain || name.endsWith(`.${domain}`);
}

/** Joins the character-strings of a TXT record ("a" "b" becomes ab). */
function txtValue(content: string): string {
	const trimmed = content.trim();
	const strings = trimmed.match(/"((?:[^"\\]|\\.)*)"/g);
	return strings
		? strings.map((part) => part.slice(1, -1).replace(/\\(.)/g, "$1")).join("")
		: trimmed;
}

function serviceForHost(host: string): string | null {
	const normalized = normalizeHost(host);
	return (
		MAIL_SERVICES.find((service) =>
			service.hosts.some((candidate) => isWithin(normalized, candidate)),
		)?.name ?? null
	);
}

function serviceForSelector(selector: string): string | null {
	return (
		MAIL_SERVICES.find((service) => service.selectors.includes(selector))
			?.name ?? null
	);
}

/**
 * The terms of an SPF record that let mail pass SPF: pass-qualified
 * mechanisms that name hosts or addresses, and `redirect=`. `exempt` hosts
 * (Ploy's) are skipped.
 */
function authorizingSpfTerms(
	spf: string,
	exempt: (host: string) => boolean,
): { term: string; host: string | null }[] {
	const terms = spf.trim().split(/\s+/).slice(1);
	const found: { term: string; host: string | null }[] = [];
	for (const term of terms) {
		const lower = term.toLowerCase();
		if (lower.startsWith("redirect=")) {
			const host = normalizeHost(lower.slice("redirect=".length));
			if (!exempt(host)) {
				found.push({ term, host });
			}
			continue;
		}
		const qualifier = /^[+?~-]/.test(lower) ? lower[0] : "+";
		if (qualifier !== "+") {
			continue;
		}
		const body = lower.replace(/^[+?~-]/, "");
		const mechanism = body.split(/[:/]/, 1)[0];
		if (!AUTHORIZING_MECHANISMS.has(mechanism)) {
			continue;
		}
		const host =
			mechanism === "include" || mechanism === "exists"
				? normalizeHost(body.slice(mechanism.length + 1))
				: null;
		if (mechanism === "include" && host && exempt(host)) {
			continue;
		}
		found.push({ term: term.replace(/^\+/, ""), host });
	}
	return found;
}

/** Names below the domain that publish their own DMARC policy. */
function namesWithOwnDmarc(domain: string, records: DmarcZoneRecord[]) {
	return records
		.filter(
			(record) =>
				record.type.toLowerCase() === "txt" &&
				record.name.startsWith("_dmarc.") &&
				/^v\s*=\s*DMARC1\s*(;|$)/i.test(txtValue(record.content)),
		)
		.map((record) => record.name.slice("_dmarc.".length))
		.filter((name) => name !== domain && isWithin(name, domain));
}

function senderOrder(a: EmailDmarcSender, b: EmailDmarcSender): number {
	return (
		a.name.localeCompare(b.name) ||
		a.kind.localeCompare(b.kind) ||
		a.detail.localeCompare(b.detail)
	);
}

/**
 * Records in the email domain's Ploy DNS zone that let a service other than
 * Ploy send mail as the domain or a subdomain without its own DMARC policy:
 *
 * - SPF at the domain authorizing anything beyond Ploy's Amazon SES (an
 *   `include:`, `a`, `mx`, `ip4`/`ip6`, `ptr`, `exists` or `redirect=`);
 * - DKIM keys (`<selector>._domainkey`) other than Ploy's DKIM tokens;
 * - MX at the domain other than Ploy's inbound MX, since mailbox providers
 *   such as Google Workspace and Microsoft 365 also send;
 * - SPF at subdomains other than Ploy's MAIL FROM domain;
 * - subdomain CNAMEs pointing at a known email service, such as SendGrid's
 *   return path.
 *
 * Records Ploy Email wrote are never counted. Mail a service sends without
 * any DNS record in the zone cannot be seen here.
 */
export function detectOtherSenders(
	input: DmarcSenderInput,
): EmailDmarcSender[] {
	const domain = normalizeHost(input.domain);
	const mailFrom = normalizeHost(input.mailFromDomain ?? `bounce.${domain}`);
	const platform = normalizeHost(input.platformDomain);
	const tokens = new Set(input.dkimTokens.map((token) => token.toLowerCase()));
	const records = input.records.map((record) => ({
		...record,
		name: normalizeHost(record.name),
		type: record.type.toLowerCase(),
	}));
	const ownDmarc = namesWithOwnDmarc(domain, records);
	const ployHost = (host: string) =>
		isWithin(host, SES_HOST) || isWithin(host, platform);

	const senders: EmailDmarcSender[] = [];
	for (const record of records) {
		if (record.ployEmail || !isWithin(record.name, domain)) {
			continue;
		}
		const dkimAt = record.name.indexOf("._domainkey.");
		const owner =
			dkimAt === -1
				? record.name
				: record.name.slice(dkimAt + "._domainkey.".length);
		if (ownDmarc.some((name) => isWithin(owner, name))) {
			continue;
		}

		if (dkimAt !== -1) {
			const selector = record.name.slice(0, dkimAt);
			const revoked =
				record.type === "txt" &&
				/(^|;)\s*p\s*=\s*(;|$)/i.test(txtValue(record.content));
			if (
				(record.type !== "txt" && record.type !== "cname") ||
				revoked ||
				(owner === domain && tokens.has(selector))
			) {
				continue;
			}
			senders.push({
				kind: "dkim",
				name: record.name,
				value: record.content,
				detail: `${selector}._domainkey`,
				service:
					serviceForSelector(selector) ??
					(record.type === "cname" ? serviceForHost(record.content) : null),
			});
			continue;
		}

		if (record.type === "txt" && record.name !== mailFrom) {
			const value = txtValue(record.content);
			if (!/^v=spf1(\s|$)/i.test(value)) {
				continue;
			}
			const atDomain = record.name === domain;
			for (const { term, host } of authorizingSpfTerms(value, (candidate) =>
				atDomain ? ployHost(candidate) : false,
			)) {
				senders.push({
					kind: atDomain ? "spf" : "subdomain_spf",
					name: record.name,
					value,
					detail: term,
					service: host ? serviceForHost(host) : null,
				});
			}
			continue;
		}

		if (record.type === "mx" && record.name === domain) {
			const host = normalizeHost(record.content.split(/\s+/).at(-1) ?? "");
			if (host === "" || PLOY_INBOUND_MX.test(host)) {
				continue;
			}
			senders.push({
				kind: "mx",
				name: record.name,
				value: record.content,
				detail: host,
				service: serviceForHost(host),
			});
			continue;
		}

		if (
			record.type === "cname" &&
			record.name !== domain &&
			record.name !== mailFrom
		) {
			const service = serviceForHost(record.content);
			if (service) {
				senders.push({
					kind: "subdomain_cname",
					name: record.name,
					value: record.content,
					detail: normalizeHost(record.content),
					service,
				});
			}
		}
	}
	return senders.sort(senderOrder);
}

/**
 * The DMARC policy Ploy publishes for a domain: the explicit setting, or with
 * AUTO, reject when its Ploy DNS zone shows no other senders and none when it
 * does or when Ploy cannot see the zone (`otherSenders` null).
 */
export function chooseDmarcPolicy(
	setting: EmailDmarcPolicy,
	otherSenders: EmailDmarcSender[] | null,
): DmarcPolicy {
	if (setting !== EmailDmarcPolicy.AUTO) {
		return setting;
	}
	return otherSenders !== null && otherSenders.length === 0 ? "reject" : "none";
}

/** The AUTO policy for a zone, with the other senders it is based on. */
export function detectDmarcPolicy(input: DmarcSenderInput): {
	policy: DmarcPolicy;
	otherSenders: EmailDmarcSender[];
} {
	const otherSenders = detectOtherSenders(input);
	return {
		policy: chooseDmarcPolicy(EmailDmarcPolicy.AUTO, otherSenders),
		otherSenders,
	};
}

/** The `_dmarc` TXT value Ploy writes for a policy. */
export function managedDmarcRecord(
	policy: DmarcPolicy,
	options: { rua?: string } = {},
): string {
	const tags =
		policy === "none"
			? ["v=DMARC1", "p=none"]
			: ["v=DMARC1", `p=${policy}`, `sp=${policy}`, "adkim=r", "aspf=r"];
	if (options.rua) {
		tags.push(`rua=mailto:${options.rua}`);
	}
	return policy === "none" ? `${tags.join("; ")};` : tags.join("; ");
}

/** The policy of a DMARC TXT value, if it has a valid `p=` tag. */
export function dmarcRecordPolicy(content: string): DmarcPolicy | null {
	const match = /(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\s*(?:;|$)/i.exec(
		txtValue(content),
	);
	return match ? (match[1].toLowerCase() as DmarcPolicy) : null;
}
