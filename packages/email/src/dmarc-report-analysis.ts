import type { EmailDmarcReportRecord } from "@meetploy/db";

/** Days of reports needed before reject is suggested. */
export const DMARC_READY_MIN_DAYS = 7;
/** Messages needed in the window before reject is suggested. */
export const DMARC_READY_MIN_MESSAGES = 50;
/** A source with at least this share of the mail must pass. */
const SIGNIFICANT_SHARE = 0.01;
const SIGNIFICANT_MIN_MESSAGES = 5;
/** A source passes when at least this share of its mail passes DMARC. */
const SOURCE_PASS_RATE = 0.98;
/** With every significant source passing, the whole domain must reach this. */
const DOMAIN_PASS_RATE = 0.95;
const MAX_SOURCE_IPS = 10;

const FORWARDING_REASONS = new Set([
	"forwarded",
	"mailing_list",
	"trusted_forwarder",
]);

export type DmarcFailureReason =
	| "no_dkim"
	| "dkim_failed"
	| "dkim_not_aligned"
	| "no_spf"
	| "spf_failed"
	| "spf_not_aligned"
	| "forwarded";

export interface DmarcReportInput {
	reporterOrg: string;
	beginAt: Date;
	endAt: Date;
	policy: string;
	records: EmailDmarcReportRecord[];
}

export interface DmarcSourceSummary {
	key: string;
	name: string;
	/** A known sending service, when recognized. */
	provider: string | null;
	ips: string[];
	ipCount: number;
	messages: number;
	passing: number;
	passRate: number;
	dkimAligned: number;
	spfAligned: number;
	/** Carries enough of the mail to block switching to reject. */
	significant: boolean;
	status: "pass" | "fail" | "minor";
	reasons: {
		reason: DmarcFailureReason;
		messages: number;
		/** The unaligned or failing domain, when there is one. */
		domain: string | null;
	}[];
	hints: string[];
}

export interface DmarcReadiness {
	verdict: "enforced" | "ready" | "not_ready" | "insufficient_data";
	daysCovered: number;
	messages: number;
	minDays: number;
	minMessages: number;
	/** What to fix, or what is still missing, before switching to reject. */
	issues: string[];
}

export interface DmarcReportSummary {
	windowDays: number;
	firstReportAt: Date | null;
	lastReportAt: Date | null;
	reports: number;
	reporters: string[];
	messages: number;
	passing: number;
	passRate: number | null;
	dispositions: { none: number; quarantine: number; reject: number };
	/** The `p=` reporters saw in the latest report. */
	publishedPolicy: string | null;
	sources: DmarcSourceSummary[];
	readiness: DmarcReadiness;
}

/** How Ploy Email itself sends for the domain, to recognize its own mail. */
export interface PloySendingIdentity {
	dkimTokens: string[];
	mailFromDomain: string | null;
}

interface ProviderRule {
	name: string;
	/** Matched against reverse DNS, DKIM and SPF domains. */
	suffixes: string[];
	selectors?: string[];
}

const PROVIDERS: ProviderRule[] = [
	{
		name: "Resend",
		suffixes: ["resend.com", "resend.dev"],
		selectors: ["resend"],
	},
	{ name: "Google Workspace", suffixes: ["google.com", "gappssmtp.com"] },
	{
		name: "Microsoft 365",
		suffixes: ["outlook.com", "onmicrosoft.com", "office365.com"],
	},
	{ name: "SendGrid", suffixes: ["sendgrid.net", "sendgrid.com"] },
	{ name: "Mailgun", suffixes: ["mailgun.net", "mailgun.org", "mailgun.info"] },
	{ name: "Postmark", suffixes: ["mtasv.net", "postmarkapp.com"] },
	{
		name: "Mailchimp",
		suffixes: ["mandrillapp.com", "mcsv.net", "mcdlv.net", "rsgsv.net"],
	},
	{ name: "Brevo", suffixes: ["sendinblue.com", "brevo.com", "sib.email"] },
	{ name: "Zoho Mail", suffixes: ["zoho.com", "zohomail.com", "zoho.eu"] },
	{ name: "Fastmail", suffixes: ["messagingengine.com", "fastmail.com"] },
	{ name: "HubSpot", suffixes: ["hubspotemail.net", "hubspot.com"] },
	{ name: "Salesforce", suffixes: ["exacttarget.com", "salesforce.com"] },
	{ name: "Yahoo", suffixes: ["yahoo.com", "yahoodns.net"] },
	{ name: "iCloud Mail", suffixes: ["icloud.com", "apple.com"] },
	{ name: "Amazon SES", suffixes: ["amazonses.com"] },
];

function hasSuffix(domain: string, suffix: string): boolean {
	return domain === suffix || domain.endsWith(`.${suffix}`);
}

/**
 * Relaxed alignment, approximated without the public suffix list: the
 * domains are equal or one is a subdomain of the other.
 */
function aligned(a: string, b: string): boolean {
	return hasSuffix(a, b) || hasSuffix(b, a);
}

/** The last two labels, enough to group reverse DNS names of one network. */
function networkName(ptr: string): string {
	return ptr.split(".").slice(-2).join(".");
}

export function classifyDmarcSource(
	record: EmailDmarcReportRecord,
	ploy: PloySendingIdentity | null,
): { key: string; name: string; provider: string | null } {
	if (
		ploy &&
		(record.dkimResults.some(
			(result) => result.selector && ploy.dkimTokens.includes(result.selector),
		) ||
			(ploy.mailFromDomain !== null &&
				record.envelopeFrom === ploy.mailFromDomain))
	) {
		return { key: "provider:ploy", name: "Ploy Email", provider: "Ploy Email" };
	}
	const domains = [
		...(record.ptr ? [record.ptr] : []),
		...record.dkimResults.map((result) => result.domain),
		...record.spfResults.map((result) => result.domain),
	];
	const selectors = record.dkimResults.map((result) => result.selector);
	const rule = PROVIDERS.find(
		(provider) =>
			provider.selectors?.some((selector) => selectors.includes(selector)) ||
			domains.some((domain) =>
				provider.suffixes.some((suffix) => hasSuffix(domain, suffix)),
			),
	);
	if (rule) {
		return {
			key: `provider:${rule.name}`,
			name: rule.name,
			provider: rule.name,
		};
	}
	if (record.ptr) {
		const network = networkName(record.ptr);
		return { key: `ptr:${network}`, name: network, provider: null };
	}
	return {
		key: `ip:${record.sourceIp}`,
		name: record.sourceIp,
		provider: null,
	};
}

function failureReasons(
	record: EmailDmarcReportRecord,
): { reason: DmarcFailureReason; domain: string | null }[] {
	if (record.reasons.some((reason) => FORWARDING_REASONS.has(reason))) {
		return [{ reason: "forwarded", domain: null }];
	}
	const reasons: { reason: DmarcFailureReason; domain: string | null }[] = [];
	const dkimPass = record.dkimResults.find(
		(result) => result.result === "pass",
	);
	if (record.dkimResults.length === 0) {
		reasons.push({ reason: "no_dkim", domain: null });
	} else if (dkimPass && !aligned(dkimPass.domain, record.headerFrom)) {
		reasons.push({ reason: "dkim_not_aligned", domain: dkimPass.domain });
	} else {
		reasons.push({
			reason: "dkim_failed",
			domain: record.dkimResults[0].domain,
		});
	}
	const spf = record.spfResults.filter((result) => result.result !== "none");
	const spfPass = spf.find((result) => result.result === "pass");
	if (spf.length === 0) {
		reasons.push({ reason: "no_spf", domain: null });
	} else if (spfPass && !aligned(spfPass.domain, record.headerFrom)) {
		reasons.push({ reason: "spf_not_aligned", domain: spfPass.domain });
	} else {
		reasons.push({ reason: "spf_failed", domain: spf[0].domain });
	}
	return reasons;
}

function sourceHints(
	source: Pick<DmarcSourceSummary, "name" | "reasons">,
	domain: string,
): string[] {
	const hints: string[] = [];
	const has = (reason: DmarcFailureReason) =>
		source.reasons.find((entry) => entry.reason === reason);
	const forwarded = has("forwarded");
	const noDkim = has("no_dkim");
	const unalignedDkim = has("dkim_not_aligned");
	const failedDkim = has("dkim_failed");
	if (noDkim) {
		hints.push(
			`Mail from ${source.name} is not DKIM-signed. Turn on DKIM signing for ${domain} there and publish the record it gives you.`,
		);
	}
	if (unalignedDkim) {
		hints.push(
			`${source.name} signs with ${unalignedDkim.domain ?? "its own domain"}, not ${domain}. Set up DKIM for your own domain there.`,
		);
	}
	if (failedDkim) {
		hints.push(
			`DKIM signatures from ${source.name} do not verify. Check that the DKIM record it asks for is published under ${domain}.`,
		);
	}
	const spfFailed = has("spf_failed");
	const spfUnaligned = has("spf_not_aligned");
	if (spfFailed && !noDkim && !unalignedDkim && !failedDkim) {
		hints.push(
			`${source.name} is not in the SPF record of ${spfFailed.domain ?? domain}.`,
		);
	}
	if (spfUnaligned && (noDkim || unalignedDkim || failedDkim)) {
		hints.push(
			`SPF passes for ${spfUnaligned.domain ?? "another domain"}, which does not align with ${domain}, so DMARC relies on DKIM.`,
		);
	}
	if (forwarded) {
		hints.push(
			"Part of this mail was forwarded or sent through a mailing list, which breaks SPF and often DKIM. Receivers usually account for it.",
		);
	}
	return hints;
}

type SourceTally = Omit<
	DmarcSourceSummary,
	"passRate" | "significant" | "status" | "hints" | "ipCount"
> & {
	ipSet: Set<string>;
	reasonCounts: Map<string, DmarcSourceSummary["reasons"][number]>;
};

function reportDay(report: DmarcReportInput): string {
	const middle = (report.beginAt.getTime() + report.endAt.getTime()) / 2;
	return new Date(middle).toISOString().slice(0, 10);
}

function readiness(
	summary: Omit<DmarcReportSummary, "readiness">,
	daysCovered: number,
): DmarcReadiness {
	const base = {
		daysCovered,
		messages: summary.messages,
		minDays: DMARC_READY_MIN_DAYS,
		minMessages: DMARC_READY_MIN_MESSAGES,
	};
	if (summary.publishedPolicy === "reject") {
		return { ...base, verdict: "enforced", issues: [] };
	}
	const missing: string[] = [];
	if (daysCovered < DMARC_READY_MIN_DAYS) {
		missing.push(
			`Reports cover ${daysCovered} of the ${DMARC_READY_MIN_DAYS} days needed.`,
		);
	}
	if (summary.messages < DMARC_READY_MIN_MESSAGES) {
		missing.push(
			`Reports count ${summary.messages} of the ${DMARC_READY_MIN_MESSAGES} messages needed.`,
		);
	}
	if (missing.length > 0) {
		return { ...base, verdict: "insufficient_data", issues: missing };
	}
	const issues = summary.sources
		.filter((source) => source.status === "fail")
		.map((source) =>
			`${source.name}: ${formatPercent(1 - source.passRate)} of ${source.messages} messages fail DMARC. ${source.hints[0] ?? ""}`.trim(),
		);
	if (
		issues.length === 0 &&
		summary.passRate !== null &&
		summary.passRate < DOMAIN_PASS_RATE
	) {
		issues.push(
			`${formatPercent(1 - summary.passRate)} of all mail fails DMARC, spread over small sources.`,
		);
	}
	return {
		...base,
		verdict: issues.length > 0 ? "not_ready" : "ready",
		issues,
	};
}

function formatPercent(value: number): string {
	return `${Math.round(value * 1000) / 10}%`;
}

/**
 * Summarizes the domain's aggregate reports of the last `windowDays`: volume,
 * pass rate, each sending source with why it fails, and whether every
 * significant source passes aligned so `p=reject` is safe.
 */
export function summarizeDmarcReports(
	domain: string,
	reports: DmarcReportInput[],
	options: {
		now?: Date;
		windowDays: number;
		ploy?: PloySendingIdentity | null;
	},
): DmarcReportSummary {
	const now = options.now ?? new Date();
	const since = now.getTime() - options.windowDays * 24 * 60 * 60 * 1000;
	const inWindow = reports
		.filter((report) => report.endAt.getTime() >= since)
		.sort((a, b) => a.endAt.getTime() - b.endAt.getTime());

	const sources = new Map<string, SourceTally>();
	const dispositions = { none: 0, quarantine: 0, reject: 0 };
	let messages = 0;
	let passing = 0;

	for (const report of inWindow) {
		for (const record of report.records) {
			const passes = record.dkim === "pass" || record.spf === "pass";
			messages += record.count;
			passing += passes ? record.count : 0;
			dispositions[record.disposition] += record.count;

			const identity = classifyDmarcSource(record, options.ploy ?? null);
			const source = sources.get(identity.key) ?? {
				...identity,
				ips: [],
				messages: 0,
				passing: 0,
				dkimAligned: 0,
				spfAligned: 0,
				reasons: [],
				ipSet: new Set<string>(),
				reasonCounts: new Map<string, DmarcSourceSummary["reasons"][number]>(),
			};
			source.ipSet.add(record.sourceIp);
			source.messages += record.count;
			source.passing += passes ? record.count : 0;
			source.dkimAligned += record.dkim === "pass" ? record.count : 0;
			source.spfAligned += record.spf === "pass" ? record.count : 0;
			if (!passes) {
				for (const failure of failureReasons(record)) {
					const key = `${failure.reason}|${failure.domain ?? ""}`;
					const entry = source.reasonCounts.get(key) ?? {
						...failure,
						messages: 0,
					};
					entry.messages += record.count;
					source.reasonCounts.set(key, entry);
				}
			}
			sources.set(identity.key, source);
		}
	}

	const threshold = Math.max(
		SIGNIFICANT_MIN_MESSAGES,
		messages * SIGNIFICANT_SHARE,
	);
	const summarized: DmarcSourceSummary[] = [...sources.values()]
		.map(({ ipSet, reasonCounts, ...source }) => {
			const reasons = [...reasonCounts.values()].sort(
				(a, b) => b.messages - a.messages,
			);
			const passRate =
				source.messages > 0 ? source.passing / source.messages : 1;
			const failing = source.messages - source.passing;
			const forwarded =
				reasons.find((entry) => entry.reason === "forwarded")?.messages ?? 0;
			// Forwarded mail is the receiver's problem, not the sender's setup.
			const significant =
				source.messages >= threshold && failing - forwarded > 0;
			const status: DmarcSourceSummary["status"] =
				passRate >= SOURCE_PASS_RATE ||
				(failing - forwarded) / source.messages < 1 - SOURCE_PASS_RATE
					? "pass"
					: significant
						? "fail"
						: "minor";
			return {
				...source,
				ips: [...ipSet].slice(0, MAX_SOURCE_IPS),
				ipCount: ipSet.size,
				passRate,
				significant,
				status,
				reasons,
				hints: sourceHints({ name: source.name, reasons }, domain),
			};
		})
		.sort((a, b) => b.messages - a.messages);

	const partial: Omit<DmarcReportSummary, "readiness"> = {
		windowDays: options.windowDays,
		firstReportAt: inWindow[0]?.beginAt ?? null,
		lastReportAt: inWindow.at(-1)?.endAt ?? null,
		reports: inWindow.length,
		reporters: [
			...new Set(inWindow.map((report) => report.reporterOrg)),
		].sort(),
		messages,
		passing,
		passRate: messages > 0 ? passing / messages : null,
		dispositions,
		publishedPolicy: inWindow.at(-1)?.policy ?? null,
		sources: summarized,
	};
	return {
		...partial,
		readiness: readiness(partial, new Set(inWindow.map(reportDay)).size),
	};
}
