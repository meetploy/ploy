import { Resolver } from "node:dns/promises";

import { inboxEmailDomain } from "@/config.js";
import { summarizeDmarcReports } from "@/dmarc-report-analysis.js";
import {
	DmarcReportError,
	extractDmarcReportXml,
	parseDmarcReportXml,
} from "@/dmarc-report-parse.js";
import { syncEmailDomainDmarc } from "@/domains.js";
import { getInboundEmail, InboundEmailTooLargeError } from "@/s3.js";
import { notifyDmarcReady } from "@/suspension-notifications.js";

import {
	and,
	db,
	EmailDmarcMessageStatus,
	EmailDomainKind,
	eq,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { DmarcReportSummary } from "@/dmarc-report-analysis.js";
import type { ParsedDmarcReport } from "@/dmarc-report-parse.js";
import type { InboundNotification } from "@/inbound.js";
import type { EmailDmarcReportRecord } from "@meetploy/db";

/** Days the dashboard, API and readiness checks summarize by default. */
export const DMARC_SUMMARY_DAYS = 30;
/** Aggregate reports are kept this long, then deleted. */
export const DMARC_REPORT_RETENTION_DAYS = 90;
/** Emails a domain's report address accepts per day; reporters send one or a few. */
export const DMARC_REPORT_EMAILS_PER_DAY = 200;
/** Reverse DNS lookups per report, to group sources by network. */
const MAX_PTR_LOOKUPS = 200;
const PTR_CONCURRENCY = 10;
const BATCH_SIZE = 10;
const LEASE_MS = 5 * 60 * 1000;
const RETRY_DELAYS_MS = [60_000, 10 * 60_000];
/** Emails addressed to the report address keep no copy beyond the inbound bucket's 14 days. */
const MESSAGE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type EmailDomainRow = typeof tables.emailDomain.$inferSelect;
type DmarcMessageRow = typeof tables.emailDmarcMessage.$inferSelect;

const ADDRESS_PATTERN = /^dmarc-([0-9a-f]{20})@(.+)$/;

/**
 * The address the domain's aggregate reports go to (`rua=mailto:…`). It lives
 * on the shared inbox domain, which publishes a wildcard
 * `*._report._dmarc.<inbox domain>` record authorizing reports for any
 * domain (RFC 7489 section 7.1).
 */
export function dmarcReportAddress(
	row: Pick<EmailDomainRow, "dmarcReportToken">,
): string {
	return `dmarc-${row.dmarcReportToken}@${inboxEmailDomain()}`;
}

/** The `rua=` tag to put into the domain's DMARC record. */
export function dmarcRuaTag(
	row: Pick<EmailDomainRow, "dmarcReportToken">,
): string {
	return `rua=mailto:${dmarcReportAddress(row)}`;
}

/** The DNS name that authorizes the report address for `domain`. */
export function dmarcReportAuthorizationName(domain: string): string {
	return `${domain}._report._dmarc.${inboxEmailDomain()}`;
}

function dmarcReportToken(address: string): string | null {
	const match = ADDRESS_PATTERN.exec(address.toLowerCase());
	return match && match[2] === inboxEmailDomain() ? match[1] : null;
}

export function isDmarcReportAddress(address: string): boolean {
	return dmarcReportToken(address) !== null;
}

/** Whether a DMARC record's `rua=` tag lists `address`. */
export function dmarcRecordHasRua(record: string, address: string): boolean {
	const tag = record
		.split(";")
		.map((part) => part.trim())
		.find((part) => /^rua\s*=/i.test(part));
	if (!tag) {
		return false;
	}
	return tag
		.slice(tag.indexOf("=") + 1)
		.split(",")
		.map((uri) =>
			decodeURIComponent(
				uri
					.trim()
					.replace(/^mailto:/i, "")
					.replace(/!\d+[kmgt]?$/i, ""),
			).toLowerCase(),
		)
		.includes(address.toLowerCase());
}

/**
 * The domain's DMARC record as public DNS answers it, and whether its `rua=`
 * sends reports to Ploy. Null when there is no single DMARC record.
 */
export async function lookupPublishedDmarc(
	row: Pick<EmailDomainRow, "domain" | "dmarcReportToken">,
): Promise<{ record: string | null; ruaPresent: boolean }> {
	const resolver = new Resolver({ timeout: 3000, tries: 2 });
	resolver.setServers(["8.8.8.8", "1.1.1.1"]);
	let records: string[] = [];
	try {
		records = (await resolver.resolveTxt(`_dmarc.${row.domain}`))
			.map((chunks) => chunks.join(""))
			.filter((value) => /^v=dmarc1\s*(;|$)/i.test(value.trim()));
	} catch {
		records = [];
	}
	const record = records.length === 1 ? records[0] : null;
	return {
		record,
		ruaPresent:
			record !== null && dmarcRecordHasRua(record, dmarcReportAddress(row)),
	};
}

/**
 * Queues a received email for the report address of one email domain. Only
 * authenticated mail to a known token of a custom domain with reports on is
 * kept; anyone can learn the address from DNS, so unauthenticated mail and
 * floods are dropped.
 */
export async function recordDmarcReportEmail(
	notification: InboundNotification,
	recipient: string,
): Promise<void> {
	const token = dmarcReportToken(recipient);
	if (!token) {
		return;
	}
	const domain = await db.query.emailDomain.findFirst({
		where: { dmarcReportToken: { eq: token } },
		columns: { id: true, kind: true, dmarcReportsEnabled: true },
	});
	const context = { sesMessageId: notification.sesMessageId };
	if (
		!domain ||
		domain.kind !== EmailDomainKind.CUSTOM ||
		!domain.dmarcReportsEnabled
	) {
		logger.info("DMARC report for an unknown or disabled address", context);
		return;
	}
	const authenticated =
		notification.spf === "PASS" || notification.dkim === "PASS";
	if (notification.virus || notification.dmarc === "FAIL" || !authenticated) {
		logger.info("DMARC report email dropped: not authenticated", {
			...context,
			spf: notification.spf,
			dkim: notification.dkim,
			dmarc: notification.dmarc,
		});
		return;
	}
	const [recent] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(tables.emailDmarcMessage)
		.where(
			and(
				eq(tables.emailDmarcMessage.emailDomainId, domain.id),
				gte(tables.emailDmarcMessage.createdAt, new Date(Date.now() - DAY_MS)),
			),
		);
	if ((recent?.count ?? 0) >= DMARC_REPORT_EMAILS_PER_DAY) {
		logger.warn("DMARC report email dropped: daily limit reached", {
			...context,
			emailDomainId: domain.id,
		});
		return;
	}
	await db
		.insert(tables.emailDmarcMessage)
		.values({
			emailDomainId: domain.id,
			sesMessageId: notification.sesMessageId,
			fromAddress: notification.from?.replace(/[\r\n]+/g, " ").slice(0, 998),
			s3Bucket: notification.bucket,
			s3Key: notification.objectKey,
			nextAttemptAt: new Date(),
		})
		.onConflictDoNothing({
			target: [
				tables.emailDmarcMessage.sesMessageId,
				tables.emailDmarcMessage.emailDomainId,
			],
		});
}

function domainCovers(parent: string, child: string): boolean {
	return parent === child || child.endsWith(`.${parent}`);
}

/**
 * Keeps the rows of a report that are about `domain`. A report must be for
 * the domain, a subdomain or its parent (whose record may carry the rua tag).
 */
export function recordsForDomain(
	report: ParsedDmarcReport,
	domain: string,
): EmailDmarcReportRecord[] {
	const policyDomain = report.policy.domain;
	if (
		!domainCovers(policyDomain, domain) &&
		!domainCovers(domain, policyDomain)
	) {
		return [];
	}
	return report.records.filter((record) =>
		domainCovers(domain, record.headerFrom),
	);
}

async function withReverseDns(
	records: EmailDmarcReportRecord[],
): Promise<EmailDmarcReportRecord[]> {
	const resolver = new Resolver({ timeout: 2000, tries: 1 });
	const ips = [...new Set(records.map((record) => record.sourceIp))].slice(
		0,
		MAX_PTR_LOOKUPS,
	);
	const names = new Map<string, string>();
	for (let index = 0; index < ips.length; index += PTR_CONCURRENCY) {
		await Promise.all(
			ips.slice(index, index + PTR_CONCURRENCY).map(async (ip) => {
				try {
					const [name] = await resolver.reverse(ip);
					if (name && name.length <= 253) {
						names.set(ip, name.toLowerCase().replace(/\.$/, ""));
					}
				} catch {
					// No PTR record: the source is grouped by IP.
				}
			}),
		);
	}
	return records.map((record) => ({
		...record,
		ptr: names.get(record.sourceIp) ?? null,
	}));
}

/**
 * Stores the reports parsed from one email. Returns how many were new and
 * why any were refused.
 */
export async function storeDmarcReports(
	row: Pick<EmailDomainRow, "id" | "domain">,
	documents: string[],
	options: { now?: Date; reverseDns?: boolean } = {},
): Promise<{ stored: number; duplicates: number; errors: string[] }> {
	const now = options.now ?? new Date();
	const result = { stored: 0, duplicates: 0, errors: [] as string[] };
	for (const xml of documents) {
		let report: ParsedDmarcReport;
		try {
			report = parseDmarcReportXml(xml);
		} catch (error) {
			if (!(error instanceof DmarcReportError)) {
				throw error;
			}
			result.errors.push(error.message);
			continue;
		}
		if (
			report.endAt.getTime() <
				now.getTime() - DMARC_REPORT_RETENTION_DAYS * DAY_MS ||
			report.beginAt.getTime() > now.getTime() + DAY_MS
		) {
			result.errors.push(
				`Report ${report.reportId} covers dates outside the retention window.`,
			);
			continue;
		}
		let records = recordsForDomain(report, row.domain);
		if (records.length === 0) {
			result.errors.push(
				`Report ${report.reportId} is about ${report.policy.domain}, not ${row.domain}.`,
			);
			continue;
		}
		if (options.reverseDns !== false) {
			records = await withReverseDns(records);
		}
		const inserted = await db
			.insert(tables.emailDmarcReport)
			.values({
				emailDomainId: row.id,
				reporterOrg: report.reporterOrg,
				reporterEmail: report.reporterEmail,
				reportId: report.reportId,
				beginAt: report.beginAt,
				endAt: report.endAt,
				policyDomain: report.policy.domain,
				policy: report.policy.p,
				subdomainPolicy: report.policy.sp,
				pct: report.policy.pct,
				adkim: report.policy.adkim,
				aspf: report.policy.aspf,
				messageCount: records.reduce((sum, record) => sum + record.count, 0),
				passCount: records.reduce(
					(sum, record) =>
						sum +
						(record.dkim === "pass" || record.spf === "pass"
							? record.count
							: 0),
					0,
				),
				records,
			})
			.onConflictDoNothing({
				target: [
					tables.emailDmarcReport.emailDomainId,
					tables.emailDmarcReport.reporterOrg,
					tables.emailDmarcReport.reportId,
				],
			})
			.returning({ id: tables.emailDmarcReport.id });
		if (inserted.length > 0) {
			result.stored++;
		} else {
			result.duplicates++;
		}
	}
	return result;
}

async function claimDueMessages(): Promise<DmarcMessageRow[]> {
	const due = db
		.select({ id: tables.emailDmarcMessage.id })
		.from(tables.emailDmarcMessage)
		.where(
			and(
				eq(tables.emailDmarcMessage.status, EmailDmarcMessageStatus.RECEIVED),
				lte(tables.emailDmarcMessage.nextAttemptAt, new Date()),
			),
		)
		.orderBy(tables.emailDmarcMessage.nextAttemptAt)
		.limit(BATCH_SIZE)
		.for("update", { skipLocked: true });
	return await db
		.update(tables.emailDmarcMessage)
		.set({
			attempts: sql`${tables.emailDmarcMessage.attempts} + 1`,
			nextAttemptAt: new Date(Date.now() + LEASE_MS),
		})
		.where(inArray(tables.emailDmarcMessage.id, due))
		.returning();
}

async function finishMessage(
	row: DmarcMessageRow,
	values: Partial<typeof tables.emailDmarcMessage.$inferInsert>,
): Promise<void> {
	await db
		.update(tables.emailDmarcMessage)
		.set({ nextAttemptAt: null, processedAt: new Date(), ...values })
		.where(eq(tables.emailDmarcMessage.id, row.id));
}

async function processMessage(row: DmarcMessageRow): Promise<void> {
	const domain = await db.query.emailDomain.findFirst({
		where: { id: { eq: row.emailDomainId } },
		columns: { id: true, domain: true },
	});
	if (!domain) {
		return;
	}
	let raw: Uint8Array;
	try {
		raw = await getInboundEmail(row.s3Bucket, row.s3Key);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const delay = RETRY_DELAYS_MS[row.attempts - 1];
		if (error instanceof InboundEmailTooLargeError || delay === undefined) {
			await finishMessage(row, {
				status: EmailDmarcMessageStatus.FAILED,
				error: message.slice(0, 1000),
			});
			return;
		}
		await db
			.update(tables.emailDmarcMessage)
			.set({ nextAttemptAt: new Date(Date.now() + delay), error: message })
			.where(eq(tables.emailDmarcMessage.id, row.id));
		return;
	}

	let documents: string[];
	try {
		documents = extractDmarcReportXml(raw);
	} catch (error) {
		if (!(error instanceof DmarcReportError)) {
			throw error;
		}
		await finishMessage(row, {
			status: EmailDmarcMessageStatus.FAILED,
			error: error.message,
		});
		return;
	}
	if (documents.length === 0) {
		await finishMessage(row, {
			status: EmailDmarcMessageStatus.FAILED,
			error: "The email has no aggregate report attached.",
		});
		return;
	}
	const result = await storeDmarcReports(domain, documents);
	const ok = result.stored + result.duplicates > 0;
	await finishMessage(row, {
		status: ok
			? EmailDmarcMessageStatus.PROCESSED
			: EmailDmarcMessageStatus.FAILED,
		reports: result.stored,
		error:
			result.errors.length > 0 ? result.errors.join(" ").slice(0, 1000) : null,
	});
	if (result.stored > 0) {
		await notifyIfReady(domain.id);
	}
}

/**
 * Tells the owners once when a domain's reports first show it is ready for
 * `p=reject`, unless it already publishes reject.
 */
export async function notifyIfReady(emailDomainId: string): Promise<boolean> {
	const row = await db.query.emailDomain.findFirst({
		where: { id: { eq: emailDomainId } },
	});
	if (!row || row.dmarcReadyNotifiedAt || !row.dmarcReportsEnabled) {
		return false;
	}
	const { summary } = await getDmarcReportOverview(row, DMARC_SUMMARY_DAYS);
	if (summary.readiness.verdict !== "ready") {
		return false;
	}
	const [claimed] = await db
		.update(tables.emailDomain)
		.set({ dmarcReadyNotifiedAt: new Date() })
		.where(
			and(
				eq(tables.emailDomain.id, row.id),
				isNull(tables.emailDomain.dmarcReadyNotifiedAt),
			),
		)
		.returning({ id: tables.emailDomain.id });
	if (!claimed) {
		return false;
	}
	await notifyDmarcReady(row.organizationId, row.domain, {
		daysCovered: summary.readiness.daysCovered,
		messages: summary.messages,
		sources: summary.sources
			.filter((source) => source.significant || source.status === "pass")
			.slice(0, 10)
			.map((source) => source.name),
	});
	return true;
}

/** Reads the aggregate reports of received report emails into the database. */
export async function processDmarcReportEmails(): Promise<void> {
	const rows = await claimDueMessages();
	for (const row of rows) {
		try {
			await processMessage(row);
		} catch (error) {
			logger.error(
				"Could not process a DMARC report email",
				error instanceof Error ? error : new Error(String(error)),
			);
			await finishMessage(row, {
				status: EmailDmarcMessageStatus.FAILED,
				error: "The report could not be processed.",
			});
		}
	}
}

/** Deletes reports past retention and report emails whose stored copy is gone. */
export async function deleteExpiredDmarcReports(
	now = new Date(),
): Promise<{ reports: number; messages: number }> {
	const reports = await db
		.delete(tables.emailDmarcReport)
		.where(
			lt(
				tables.emailDmarcReport.endAt,
				new Date(now.getTime() - DMARC_REPORT_RETENTION_DAYS * DAY_MS),
			),
		)
		.returning({ id: tables.emailDmarcReport.id });
	const messages = await db
		.delete(tables.emailDmarcMessage)
		.where(
			lt(
				tables.emailDmarcMessage.createdAt,
				new Date(now.getTime() - MESSAGE_RETENTION_MS),
			),
		)
		.returning({ id: tables.emailDmarcMessage.id });
	return { reports: reports.length, messages: messages.length };
}

export interface DmarcReportOverview {
	enabled: boolean;
	address: string;
	ruaTag: string;
	authorizationName: string;
	summary: DmarcReportSummary;
	recentReports: {
		id: string;
		reporterOrg: string;
		reportId: string;
		beginAt: Date;
		endAt: Date;
		messages: number;
		passing: number;
	}[];
	/** The latest report email that could not be read, if any is recent. */
	lastFailure: { receivedAt: Date; error: string } | null;
}

/** Everything the dashboard, API and CLI show about a domain's reports. */
export async function getDmarcReportOverview(
	row: EmailDomainRow,
	windowDays: number,
	now = new Date(),
): Promise<DmarcReportOverview> {
	const since = new Date(now.getTime() - windowDays * DAY_MS);
	const [reports, failure] = await Promise.all([
		db.query.emailDmarcReport.findMany({
			where: { emailDomainId: { eq: row.id }, endAt: { gte: since } },
			orderBy: { endAt: "desc" },
			limit: 2000,
		}),
		db.query.emailDmarcMessage.findFirst({
			where: {
				emailDomainId: { eq: row.id },
				status: EmailDmarcMessageStatus.FAILED,
				createdAt: { gte: since },
			},
			orderBy: { createdAt: "desc" },
			columns: { createdAt: true, error: true },
		}),
	]);
	return {
		enabled: row.dmarcReportsEnabled,
		address: dmarcReportAddress(row),
		ruaTag: dmarcRuaTag(row),
		authorizationName: dmarcReportAuthorizationName(row.domain),
		summary: summarizeDmarcReports(row.domain, reports, {
			now,
			windowDays,
			ploy: { dkimTokens: row.dkimTokens, mailFromDomain: row.mailFromDomain },
		}),
		recentReports: reports.slice(0, 20).map((report) => ({
			id: report.id,
			reporterOrg: report.reporterOrg,
			reportId: report.reportId,
			beginAt: report.beginAt,
			endAt: report.endAt,
			messages: report.messageCount,
			passing: report.passCount,
		})),
		lastFailure: failure
			? {
					receivedAt: failure.createdAt,
					error: failure.error ?? "The report could not be read.",
				}
			: null,
	};
}

/**
 * Turns report collection on or off for a domain. On Ploy DNS the `rua=` tag
 * is added to or removed from the DMARC record Ploy manages.
 */
export async function setDmarcReportsEnabled(
	row: EmailDomainRow,
	enabled: boolean,
): Promise<EmailDomainRow> {
	const [updated] = await db
		.update(tables.emailDomain)
		.set({ dmarcReportsEnabled: enabled })
		.where(eq(tables.emailDomain.id, row.id))
		.returning();
	return await syncEmailDomainDmarc(updated);
}
