import { platformEmailDomain } from "@/config.js";
import { checkEmailDnsRecords } from "@/dns-check.js";
import { EmailError } from "@/errors.js";
import {
	publishPlatformRecords,
	removePlatformRecords,
} from "@/platform-dns.js";
import { emailProvider } from "@/providers/index.js";
import { emailDomainRecords } from "@/records.js";

import {
	db,
	DnsManagementMode,
	DnsRecordType,
	DomainVerificationStatus,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	tables,
} from "@meetploy/db";
import { isDmarcRecord, queueDomainSync } from "@meetploy/dns";
import { logger } from "@meetploy/logger";

import type { RecordCheck } from "@/dns-check.js";
import type { EmailDnsRecord } from "@/records.js";
import type { EmailDomainRecordChecks } from "@meetploy/db";

export type EmailDomainRow = typeof tables.emailDomain.$inferSelect;
type OrganizationDomainRow = typeof tables.organizationDomain.$inferSelect;

/** SES tenant isolating one organization's sending reputation. */
export function tenantName(organizationId: string): string {
	return `org-${organizationId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function isPlatformDomain(domain: string): boolean {
	return (
		domain === platformEmailDomain() ||
		domain.endsWith(`.${platformEmailDomain()}`)
	);
}

/**
 * The organization's Ploy DNS domain that hosts `domain` (itself or a parent),
 * when Ploy answers for it and can write the email records itself.
 */
export async function findManagedDnsDomain(
	organizationId: string,
	domain: string,
): Promise<OrganizationDomainRow | null> {
	const candidates = await db.query.organizationDomain.findMany({
		where: {
			organizationId: { eq: organizationId },
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			nsVerified: true,
			verificationStatus: DomainVerificationStatus.VERIFIED,
		},
	});
	const matches = candidates
		.filter(
			(candidate) =>
				domain === candidate.domain || domain.endsWith(`.${candidate.domain}`),
		)
		.sort((a, b) => b.domain.length - a.domain.length);
	return matches[0] ?? null;
}

/**
 * Whether mail to the domain is accepted for routing to workers: always for
 * the organization's ploy.email domain, for custom domains once enabled.
 */
export function isReceivingDomain(
	row: Pick<EmailDomainRow, "kind" | "receivingEnabled">,
): boolean {
	return row.kind === EmailDomainKind.PLATFORM || row.receivingEnabled;
}

/** DNS records the domain needs, given what Ploy already knows about it. */
export function emailDomainDnsRecords(
	row: Pick<
		EmailDomainRow,
		"domain" | "kind" | "dkimTokens" | "mailFromDomain" | "receivingEnabled"
	>,
): EmailDnsRecord[] {
	return emailDomainRecords({
		domain: row.domain,
		dkimTokens: row.dkimTokens,
		mailFromDomain: row.mailFromDomain,
		includeDmarc: row.kind === EmailDomainKind.CUSTOM,
		receiving: isReceivingDomain(row),
	});
}

/** Checks a custom domain's records against public DNS, for storing. */
async function checkDomainRecords(
	row: EmailDomainRow,
): Promise<EmailDomainRecordChecks | undefined> {
	if (row.kind !== EmailDomainKind.CUSTOM) {
		return undefined;
	}
	const records = emailDomainDnsRecords(row);
	const checks = await checkEmailDnsRecords(row.domain, records);
	return {
		checkedAt: new Date().toISOString(),
		records: records.map((record, index) => ({
			type: record.type,
			name: record.name,
			value: record.value,
			...checks[index],
		})),
	};
}

/**
 * The stored check of each record, aligned with `records`. Checks are dropped
 * when the record set changed since they ran.
 */
export function storedRecordChecks(
	row: Pick<EmailDomainRow, "recordChecks">,
	records: EmailDnsRecord[],
): { checkedAt: Date | null; checks: (RecordCheck | undefined)[] } {
	const stored = row.recordChecks;
	const current =
		stored?.records.length === records.length &&
		stored.records.every(
			(check, index) =>
				check.type === records[index].type &&
				check.name === records[index].name &&
				check.value === records[index].value,
		);
	if (!stored || !current) {
		return { checkedAt: null, checks: records.map(() => undefined) };
	}
	return {
		checkedAt: new Date(stored.checkedAt),
		checks: stored.records.map(({ status, found, hint }) => ({
			status,
			found,
			hint,
		})),
	};
}

function relativeName(fqdn: string, zone: string): string {
	return fqdn === zone ? "@" : fqdn.slice(0, -(zone.length + 1));
}

const RECORD_TYPES: Record<EmailDnsRecord["type"], DnsRecordType> = {
	CNAME: DnsRecordType.CNAME,
	MX: DnsRecordType.MX,
	TXT: DnsRecordType.TXT,
};

/**
 * Writes the email records into the organization's Ploy DNS zone. A DMARC
 * record is only added when the domain has none of the customer's own, never
 * replaced. The DMARC record Ploy wrote earlier is rewritten with the rest,
 * or dropped once the customer has their own. A customer takes DMARC over by
 * adding a `_dmarc` record or editing Ploy's, which detaches it from the email
 * domain (see the DNS record routes).
 */
async function writeManagedRecords(
	row: EmailDomainRow,
	zone: Pick<OrganizationDomainRow, "id" | "domain">,
): Promise<void> {
	const dmarcRecords = await db.query.dnsRecord.findMany({
		where: {
			organizationDomainId: { eq: zone.id },
			name: { eq: relativeName(`_dmarc.${row.domain}`, zone.domain) },
			type: DnsRecordType.TXT,
		},
		columns: { emailDomainId: true, type: true, content: true },
	});
	const existingDmarc = dmarcRecords.some(
		(record) => record.emailDomainId !== row.id && isDmarcRecord(record),
	);
	const records = emailDomainDnsRecords(row).filter(
		(record) => record.purpose !== "dmarc" || !existingDmarc,
	);
	if (records.length === 0) {
		return;
	}

	await db.transaction(async (tx) => {
		await tx
			.delete(tables.dnsRecord)
			.where(eq(tables.dnsRecord.emailDomainId, row.id));
		await tx.insert(tables.dnsRecord).values(
			records.map((record) => ({
				organizationDomainId: zone.id,
				emailDomainId: row.id,
				name: relativeName(record.name, zone.domain),
				type: RECORD_TYPES[record.type],
				content: record.value,
				priority: record.priority,
				ttl: 3600,
			})),
		);
	});

	queueDomainSync(zone.id);
}

async function createIdentity(row: EmailDomainRow): Promise<EmailDomainRow> {
	try {
		const provider = emailProvider();
		const identity = await provider.createDomainIdentity(row.domain, {
			tenant: tenantName(row.organizationId),
			mailFromDomain: `bounce.${row.domain}`,
		});
		const [updated] = await db
			.update(tables.emailDomain)
			.set({
				dkimTokens: identity.dkimTokens,
				mailFromDomain: identity.mailFromDomain,
				...(provider.verifiesDomains
					? {}
					: { status: EmailDomainStatus.VERIFIED, verifiedAt: new Date() }),
			})
			.where(eq(tables.emailDomain.id, row.id))
			.returning();
		return updated;
	} catch (error) {
		await db
			.delete(tables.emailDomain)
			.where(eq(tables.emailDomain.id, row.id));
		logger.error(
			"Could not create email domain identity",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new EmailError(
			"provider_error",
			"The email provider could not register this domain. Try again shortly.",
		);
	}
}

async function insertDomain(
	organizationId: string,
	domain: string,
	kind: EmailDomainKind,
): Promise<EmailDomainRow> {
	const existing = await db.query.emailDomain.findFirst({
		where: { domain: { eq: domain } },
		columns: { id: true },
	});
	if (existing) {
		throw new EmailError(
			"domain_taken",
			"This domain is already used for email by an organization.",
		);
	}
	const [row] = await db
		.insert(tables.emailDomain)
		.values({ organizationId, domain, kind })
		.returning();
	return row;
}

/** Ensures the organization's provider tenant exists before it sends. */
export async function ensureOrganizationTenant(
	organizationId: string,
): Promise<void> {
	await emailProvider().ensureTenant(tenantName(organizationId));
}

/**
 * Creates <label>.ploy.email for an organization. Ploy owns the zone, so the
 * records are published immediately and the customer never sees them.
 */
export async function provisionPlatformDomain(
	organizationId: string,
	label: string,
): Promise<EmailDomainRow> {
	const row = await createIdentity(
		await insertDomain(
			organizationId,
			`${label}.${platformEmailDomain()}`,
			EmailDomainKind.PLATFORM,
		),
	);
	await publishPlatformRecords(emailDomainDnsRecords(row));
	return row;
}

/**
 * Adds a customer domain. On Ploy DNS the records are written automatically;
 * otherwise the customer adds the records returned by `emailDomainDnsRecords`.
 */
export async function addCustomDomain(
	organizationId: string,
	domain: string,
): Promise<{ row: EmailDomainRow; managedDns: boolean }> {
	if (isPlatformDomain(domain)) {
		throw new EmailError(
			"invalid_domain",
			`Domains under ${platformEmailDomain()} are assigned by Ploy.`,
		);
	}
	const row = await createIdentity(
		await insertDomain(organizationId, domain, EmailDomainKind.CUSTOM),
	);
	const zone = await findManagedDnsDomain(organizationId, domain);
	if (zone) {
		await writeManagedRecords(row, zone);
	}
	return { row, managedDns: zone !== null };
}

/**
 * Turns receiving on or off for a custom domain. On Ploy DNS the MX record is
 * written or removed with the other records; otherwise the customer adds it.
 */
export async function setEmailDomainReceiving(
	row: EmailDomainRow,
	enabled: boolean,
): Promise<EmailDomainRow> {
	if (row.kind !== EmailDomainKind.CUSTOM) {
		throw new EmailError(
			"invalid_domain",
			"The organization's ploy.email domain always receives email.",
		);
	}
	const [updated] = await db
		.update(tables.emailDomain)
		.set({ receivingEnabled: enabled })
		.where(eq(tables.emailDomain.id, row.id))
		.returning();
	const zone = await findManagedDnsDomain(updated.organizationId, row.domain);
	if (zone) {
		await writeManagedRecords(updated, zone);
	}
	return updated;
}

/**
 * Called after a DMARC record at `recordName` (relative to the zone) was
 * deleted: when that name belongs to a custom email domain on this zone and no
 * other DMARC record is left there, Ploy publishes its default policy again,
 * so the domain is never left without DMARC.
 */
export async function restoreDefaultDmarc(
	zone: Pick<OrganizationDomainRow, "id" | "domain" | "organizationId">,
	recordName: string,
): Promise<void> {
	const name = recordName.toLowerCase();
	const domain =
		name === "_dmarc"
			? zone.domain
			: name.startsWith("_dmarc.")
				? `${name.slice("_dmarc.".length)}.${zone.domain}`
				: null;
	if (!domain) {
		return;
	}
	const row = await db.query.emailDomain.findFirst({
		where: {
			organizationId: { eq: zone.organizationId },
			domain: { eq: domain },
			kind: EmailDomainKind.CUSTOM,
		},
	});
	if (!row) {
		return;
	}
	const managedZone = await findManagedDnsDomain(row.organizationId, domain);
	if (managedZone?.id === zone.id) {
		await writeManagedRecords(row, managedZone);
	}
}

/**
 * Publishes a ploy.email domain's records again. Unchanged records are left
 * alone, so this also adds records introduced after the domain was created,
 * such as the inbound MX.
 */
export async function republishPlatformDomain(
	row: EmailDomainRow,
): Promise<void> {
	if (row.kind === EmailDomainKind.PLATFORM) {
		await publishPlatformRecords(emailDomainDnsRecords(row));
	}
}

/**
 * Re-reads verification from the provider and, for custom domains, checks
 * each record against public DNS, then stores both.
 */
export async function refreshEmailDomain(
	row: EmailDomainRow,
): Promise<EmailDomainRow> {
	const now = new Date();
	const recordChecks = await checkDomainRecords(row);
	try {
		const status = await emailProvider().getDomainIdentityStatus(row.domain);
		const next = status.verified
			? EmailDomainStatus.VERIFIED
			: status.dkim === "failed"
				? EmailDomainStatus.FAILED
				: row.status === EmailDomainStatus.VERIFIED
					? EmailDomainStatus.FAILED
					: EmailDomainStatus.PENDING;
		if (row.status === EmailDomainStatus.VERIFIED && next !== row.status) {
			logger.warn("Email domain stopped verifying", {
				domain: row.domain,
				organizationId: row.organizationId,
			});
		}
		const [updated] = await db
			.update(tables.emailDomain)
			.set({
				status: next,
				verifiedAt:
					next === EmailDomainStatus.VERIFIED
						? (row.verifiedAt ?? now)
						: row.verifiedAt,
				lastCheckedAt: now,
				lastError: status.error,
				recordChecks,
			})
			.where(eq(tables.emailDomain.id, row.id))
			.returning();
		return updated;
	} catch (error) {
		logger.warn("Could not refresh email domain", {
			domain: row.domain,
			err: error instanceof Error ? error : new Error(String(error)),
		});
		const [updated] = await db
			.update(tables.emailDomain)
			.set({ lastCheckedAt: now, recordChecks })
			.where(eq(tables.emailDomain.id, row.id))
			.returning();
		return updated;
	}
}

/** Removes the domain, its provider identity and any records Ploy wrote. */
export async function removeEmailDomain(row: EmailDomainRow): Promise<void> {
	await emailProvider().deleteDomainIdentity(row.domain);
	if (row.kind === EmailDomainKind.PLATFORM) {
		await removePlatformRecords(emailDomainDnsRecords(row));
	}
	const managedRecords = await db.query.dnsRecord.findMany({
		where: { emailDomainId: { eq: row.id } },
		columns: { organizationDomainId: true },
	});
	await db.delete(tables.emailDomain).where(eq(tables.emailDomain.id, row.id));
	for (const zoneId of new Set(
		managedRecords.map((record) => record.organizationDomainId),
	)) {
		queueDomainSync(zoneId);
	}
}
