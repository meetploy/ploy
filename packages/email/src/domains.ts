import { canAddReceiveOnlyDomains, platformEmailDomain } from "@/config.js";
import { dmarcReportAddress } from "@/dmarc-reports.js";
import {
	chooseDmarcPolicy,
	detectOtherSenders,
	dmarcRecordPolicy,
	managedDmarcRecord,
} from "@/dmarc.js";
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
	EmailDmarcPolicy,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	inArray,
	tables,
} from "@meetploy/db";
import { isDmarcRecord, queueDomainSync } from "@meetploy/dns";
import { logger } from "@meetploy/logger";

import type { DmarcPolicy } from "@/dmarc.js";
import type { RecordCheck } from "@/dns-check.js";
import type { EmailDnsRecord } from "@/records.js";
import type { EmailDmarcSender, EmailDomainRecordChecks } from "@meetploy/db";

export type EmailDomainRow = typeof tables.emailDomain.$inferSelect;
type OrganizationDomainRow = typeof tables.organizationDomain.$inferSelect;
type DnsRecordRow = typeof tables.dnsRecord.$inferSelect;
type Zone = Pick<OrganizationDomainRow, "id" | "domain">;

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

function isWithinDomain(name: string, domain: string): boolean {
	return name === domain || name.endsWith(`.${domain}`);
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
		.filter((candidate) => isWithinDomain(domain, candidate.domain))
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

/**
 * The domain's verification status. A receive-only domain keeps it apart from
 * `status`, which means "may send" and stays pending for it.
 */
export function emailDomainVerification(
	row: Pick<EmailDomainRow, "status" | "receiveOnlyStatus">,
): EmailDomainStatus {
	return row.receiveOnlyStatus ?? row.status;
}

/** The column update that stores a verification status. */
function verificationUpdate(
	row: Pick<EmailDomainRow, "receiveOnlyStatus">,
	status: EmailDomainStatus,
): Partial<Pick<EmailDomainRow, "status" | "receiveOnlyStatus">> {
	return row.receiveOnlyStatus === null
		? { status }
		: { receiveOnlyStatus: status };
}

/** The first of `domains` the organization added as receive-only, if any. */
export async function findReceiveOnlyDomain(
	organizationId: string,
	domains: string[],
): Promise<string | null> {
	const row = await db.query.emailDomain.findFirst({
		where: {
			organizationId: { eq: organizationId },
			domain: { in: domains.map((domain) => domain.toLowerCase()) },
			receiveOnlyStatus: { isNotNull: true },
		},
		columns: { domain: true },
	});
	return row?.domain ?? null;
}

/** The DMARC policy Ploy publishes, or suggests, for a custom domain. */
export function emailDomainDmarcPolicy(
	row: Pick<EmailDomainRow, "dmarcPolicy" | "dmarcSenders">,
): DmarcPolicy {
	return chooseDmarcPolicy(row.dmarcPolicy, row.dmarcSenders);
}

type DmarcRecordFields = Pick<
	EmailDomainRow,
	"dmarcPolicy" | "dmarcSenders" | "dmarcReportsEnabled" | "dmarcReportToken"
>;

/**
 * The `_dmarc` value Ploy writes, or suggests, for a custom domain: its
 * policy, and Ploy's report address while reports are collected.
 */
export function emailDomainDmarcRecord(row: DmarcRecordFields): string {
	return managedDmarcRecord(emailDomainDmarcPolicy(row), {
		rua: row.dmarcReportsEnabled ? dmarcReportAddress(row) : undefined,
	});
}

/** DNS records the domain needs, given what Ploy already knows about it. */
export function emailDomainDnsRecords(
	row: Pick<
		EmailDomainRow,
		"domain" | "kind" | "dkimTokens" | "mailFromDomain" | "receivingEnabled"
	> &
		DmarcRecordFields,
): EmailDnsRecord[] {
	return emailDomainRecords({
		domain: row.domain,
		dkimTokens: row.dkimTokens,
		mailFromDomain: row.mailFromDomain,
		dmarc:
			row.kind === EmailDomainKind.CUSTOM ? emailDomainDmarcRecord(row) : null,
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

function absoluteName(name: string, zone: string): string {
	return name === "@" ? zone : `${name}.${zone}`;
}

const RECORD_TYPES: Record<EmailDnsRecord["type"], DnsRecordType> = {
	CNAME: DnsRecordType.CNAME,
	MX: DnsRecordType.MX,
	TXT: DnsRecordType.TXT,
};

async function zoneRecords(zoneId: string): Promise<DnsRecordRow[]> {
	return await db.query.dnsRecord.findMany({
		where: { organizationDomainId: { eq: zoneId } },
	});
}

function sameSenders(
	a: EmailDmarcSender[] | null,
	b: EmailDmarcSender[] | null,
): boolean {
	if (a === null || b === null) {
		return a === b;
	}
	return (
		a.length === b.length &&
		a.every(
			(sender, index) =>
				sender.kind === b[index].kind &&
				sender.name === b[index].name &&
				sender.value === b[index].value &&
				sender.detail === b[index].detail &&
				sender.service === b[index].service,
		)
	);
}

async function storeDmarcSenders(
	row: EmailDomainRow,
	senders: EmailDmarcSender[] | null,
): Promise<EmailDomainRow> {
	if (sameSenders(senders, row.dmarcSenders)) {
		return row;
	}
	const [updated] = await db
		.update(tables.emailDomain)
		.set({ dmarcSenders: senders })
		.where(eq(tables.emailDomain.id, row.id))
		.returning();
	const before = emailDomainDmarcPolicy(row);
	const after = emailDomainDmarcPolicy(updated);
	if (before !== after) {
		logger.info("Email domain DMARC policy changed", {
			domain: row.domain,
			organizationId: row.organizationId,
			from: before,
			to: after,
			otherSenders: (senders ?? []).map(
				(sender) => `${sender.name} ${sender.detail}`,
			),
		});
	}
	return updated;
}

/** Finds the zone's other mail senders for the domain and stores them. */
async function detectZoneSenders(
	row: EmailDomainRow,
	zone: Zone,
	records: DnsRecordRow[],
): Promise<EmailDomainRow> {
	return await storeDmarcSenders(
		row,
		detectOtherSenders({
			domain: row.domain,
			dkimTokens: row.dkimTokens,
			mailFromDomain: row.mailFromDomain,
			platformDomain: platformEmailDomain(),
			records: records.map((record) => ({
				name: absoluteName(record.name, zone.domain),
				type: record.type,
				content: record.content,
				ployEmail: record.emailDomainId !== null,
			})),
		}),
	);
}

function dmarcRecordsAtName(
	row: EmailDomainRow,
	zone: Zone,
	records: DnsRecordRow[],
): { managed: DnsRecordRow[]; customer: DnsRecordRow[] } {
	const name = relativeName(`_dmarc.${row.domain}`, zone.domain);
	const atName = records.filter(
		(record) => record.name === name && isDmarcRecord(record),
	);
	return {
		managed: atName.filter((record) => record.emailDomainId === row.id),
		customer: atName.filter((record) => record.emailDomainId !== row.id),
	};
}

/**
 * Writes the email records into the organization's Ploy DNS zone. A DMARC
 * record is only added when the domain has none of the customer's own, never
 * replaced; its policy follows the domain's DMARC setting and the other mail
 * senders in the zone. The DMARC record Ploy wrote earlier is rewritten with
 * the rest, or dropped once the customer has their own. A customer takes DMARC
 * over by adding a `_dmarc` record or editing Ploy's, which detaches it from
 * the email domain (see the DNS record routes).
 */
async function writeManagedRecords(
	row: EmailDomainRow,
	zone: Zone,
): Promise<EmailDomainRow> {
	const existing = await zoneRecords(zone.id);
	const current = await detectZoneSenders(row, zone, existing);
	const existingDmarc =
		dmarcRecordsAtName(current, zone, existing).customer.length > 0;
	const records = emailDomainDnsRecords(current).filter(
		(record) => record.purpose !== "dmarc" || !existingDmarc,
	);
	if (records.length === 0) {
		return current;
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
	return current;
}

/**
 * Brings the domain's DMARC record in line with its setting and the zone's
 * other senders: Ploy's record is rewritten when the policy changed, written
 * again when it is missing, and dropped when the customer has their own.
 * Returns whether a record changed; the caller syncs the zone.
 */
async function reconcileDmarc(
	row: EmailDomainRow,
	zone: Zone,
	records: DnsRecordRow[],
): Promise<{ row: EmailDomainRow; changed: boolean }> {
	const current = await detectZoneSenders(row, zone, records);
	const { managed, customer } = dmarcRecordsAtName(current, zone, records);
	if (customer.length > 0) {
		if (managed.length > 0) {
			await db.delete(tables.dnsRecord).where(
				inArray(
					tables.dnsRecord.id,
					managed.map((record) => record.id),
				),
			);
		}
		return { row: current, changed: managed.length > 0 };
	}
	if (managed.length === 0) {
		return { row: await writeManagedRecords(current, zone), changed: true };
	}

	const value = emailDomainDmarcRecord(current);
	const [kept, ...extra] = managed;
	if (kept.content === value && extra.length === 0) {
		return { row: current, changed: false };
	}
	await db.transaction(async (tx) => {
		await tx
			.update(tables.dnsRecord)
			.set({ content: value })
			.where(eq(tables.dnsRecord.id, kept.id));
		if (extra.length > 0) {
			await tx.delete(tables.dnsRecord).where(
				inArray(
					tables.dnsRecord.id,
					extra.map((record) => record.id),
				),
			);
		}
	});
	return { row: current, changed: true };
}

/**
 * Recomputes the DMARC record of every custom email domain a Ploy DNS zone
 * hosts, after the zone's records changed. A sender added to the zone (an SPF
 * include, a DKIM key, Google's MX) lowers an AUTO policy to none in the same
 * request, so the new sender's mail is not rejected; removing the last one
 * raises it to reject again. Returns whether a record changed; the caller
 * syncs the zone.
 */
export async function syncZoneDmarc(
	zone: Pick<OrganizationDomainRow, "id" | "domain" | "organizationId">,
): Promise<boolean> {
	const rows = await db.query.emailDomain.findMany({
		where: {
			organizationId: { eq: zone.organizationId },
			kind: EmailDomainKind.CUSTOM,
		},
	});
	let changed = false;
	for (const row of rows) {
		if (!isWithinDomain(row.domain, zone.domain)) {
			continue;
		}
		const managedZone = await findManagedDnsDomain(
			row.organizationId,
			row.domain,
		);
		if (managedZone?.id !== zone.id) {
			continue;
		}
		const result = await reconcileDmarc(
			row,
			managedZone,
			await zoneRecords(zone.id),
		);
		changed = result.changed || changed;
	}
	return changed;
}

/**
 * Recomputes one custom domain's DMARC record from its Ploy DNS zone. Off
 * Ploy DNS, the other senders are unknown and AUTO suggests none.
 */
export async function syncEmailDomainDmarc(
	row: EmailDomainRow,
): Promise<EmailDomainRow> {
	if (row.kind !== EmailDomainKind.CUSTOM) {
		return row;
	}
	const zone = await findManagedDnsDomain(row.organizationId, row.domain);
	if (!zone) {
		return await storeDmarcSenders(row, null);
	}
	const result = await reconcileDmarc(row, zone, await zoneRecords(zone.id));
	if (result.changed) {
		queueDomainSync(zone.id);
	}
	return result.row;
}

export interface EmailDomainDmarc {
	setting: EmailDmarcPolicy;
	/** The policy Ploy writes on Ploy DNS, or suggests elsewhere. */
	policy: DmarcPolicy;
	/**
	 * ploy: Ploy writes `_dmarc` in its DNS zone. customer: the zone has the
	 * customer's own DMARC record, which Ploy leaves alone. external: the
	 * domain is not on Ploy DNS; the customer publishes the record.
	 */
	owner: "ploy" | "customer" | "external";
	/** The DMARC record in effect in the Ploy DNS zone. */
	record: string | null;
	/** The policy of `record`. */
	recordPolicy: DmarcPolicy | null;
	/** Other mail senders in the zone; null when Ploy does not host it. */
	otherSenders: EmailDmarcSender[] | null;
}

/** The domain's DMARC policy, who owns the record, and why. */
export async function emailDomainDmarc(
	row: EmailDomainRow,
	zone: Zone | null,
): Promise<EmailDomainDmarc | null> {
	if (row.kind !== EmailDomainKind.CUSTOM) {
		return null;
	}
	const policy = emailDomainDmarcPolicy(row);
	const base = {
		setting: row.dmarcPolicy,
		policy,
		otherSenders: zone ? row.dmarcSenders : null,
	};
	if (!zone) {
		return { ...base, owner: "external", record: null, recordPolicy: null };
	}
	const records = await db.query.dnsRecord.findMany({
		where: {
			organizationDomainId: { eq: zone.id },
			name: { eq: relativeName(`_dmarc.${row.domain}`, zone.domain) },
			type: DnsRecordType.TXT,
		},
	});
	const { managed, customer } = dmarcRecordsAtName(row, zone, records);
	const own = customer.at(0);
	const record = own?.content ?? managed.at(0)?.content ?? null;
	return {
		...base,
		owner: own ? "customer" : "ploy",
		record,
		recordPolicy: record ? dmarcRecordPolicy(record) : null,
	};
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
					: {
							...verificationUpdate(row, EmailDomainStatus.VERIFIED),
							verifiedAt: new Date(),
						}),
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
	dmarcPolicy: EmailDmarcPolicy = EmailDmarcPolicy.AUTO,
	receiveOnly = false,
): Promise<EmailDomainRow> {
	// The insert itself decides who gets the domain, so of two concurrent
	// registrations the loser stops here, before the provider is called.
	const rows = await db
		.insert(tables.emailDomain)
		.values({
			organizationId,
			domain,
			kind,
			dmarcPolicy,
			receiveOnlyStatus: receiveOnly ? EmailDomainStatus.PENDING : null,
		})
		.onConflictDoNothing({ target: tables.emailDomain.domain })
		.returning();
	const row = rows.at(0);
	if (!row) {
		throw new EmailError(
			"domain_taken",
			"This domain is already used for email by an organization.",
		);
	}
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
 * `receiveOnly` is fixed here: nothing turns sending on for the domain later.
 */
export async function addCustomDomain(
	organizationId: string,
	domain: string,
	dmarcPolicy: EmailDmarcPolicy = EmailDmarcPolicy.AUTO,
	receiveOnly = false,
): Promise<{ row: EmailDomainRow; managedDns: boolean }> {
	if (receiveOnly && !canAddReceiveOnlyDomains(organizationId)) {
		throw new EmailError(
			"access_not_approved",
			"Receive-only domains are not available for this organization.",
		);
	}
	if (isPlatformDomain(domain)) {
		throw new EmailError(
			"invalid_domain",
			`Domains under ${platformEmailDomain()} are assigned by Ploy.`,
		);
	}
	const row = await createIdentity(
		await insertDomain(
			organizationId,
			domain,
			EmailDomainKind.CUSTOM,
			dmarcPolicy,
			receiveOnly,
		),
	);
	const zone = await findManagedDnsDomain(organizationId, domain);
	if (!zone) {
		return { row, managedDns: false };
	}
	return { row: await writeManagedRecords(row, zone), managedDns: true };
}

function assertCustomDomain(row: EmailDomainRow, message: string): void {
	if (row.kind !== EmailDomainKind.CUSTOM) {
		throw new EmailError("invalid_domain", message);
	}
}

/**
 * Turns receiving on or off for a custom domain. On Ploy DNS the MX record is
 * written or removed with the other records; otherwise the customer adds it.
 */
export async function setEmailDomainReceiving(
	row: EmailDomainRow,
	enabled: boolean,
): Promise<EmailDomainRow> {
	assertCustomDomain(
		row,
		"The organization's ploy.email domain always receives email.",
	);
	const [updated] = await db
		.update(tables.emailDomain)
		.set({ receivingEnabled: enabled })
		.where(eq(tables.emailDomain.id, row.id))
		.returning();
	const zone = await findManagedDnsDomain(updated.organizationId, row.domain);
	return zone ? await writeManagedRecords(updated, zone) : updated;
}

/**
 * Sets the DMARC policy Ploy writes for a custom domain. An explicit policy is
 * written even when the zone has other senders; AUTO follows the zone.
 */
export async function setEmailDomainDmarcPolicy(
	row: EmailDomainRow,
	policy: EmailDmarcPolicy,
): Promise<EmailDomainRow> {
	assertCustomDomain(
		row,
		"Ploy manages DMARC for the organization's ploy.email domain.",
	);
	const [updated] = await db
		.update(tables.emailDomain)
		.set({ dmarcPolicy: policy })
		.where(eq(tables.emailDomain.id, row.id))
		.returning();
	return await syncEmailDomainDmarc(updated);
}

/**
 * Hands the domain's DMARC record back to Ploy: removes the customer's own
 * `_dmarc` record from the Ploy DNS zone and writes Ploy's from the setting.
 */
export async function restorePloyDmarc(
	row: EmailDomainRow,
): Promise<EmailDomainRow> {
	assertCustomDomain(
		row,
		"Ploy manages DMARC for the organization's ploy.email domain.",
	);
	const zone = await findManagedDnsDomain(row.organizationId, row.domain);
	if (!zone) {
		throw new EmailError(
			"invalid_domain",
			"Ploy only writes DMARC records on Ploy DNS. Change the record at your DNS provider.",
		);
	}
	const { customer } = dmarcRecordsAtName(
		row,
		zone,
		await zoneRecords(zone.id),
	);
	if (customer.length > 0) {
		await db.delete(tables.dnsRecord).where(
			inArray(
				tables.dnsRecord.id,
				customer.map((record) => record.id),
			),
		);
		logger.info("Customer DMARC record handed back to Ploy Email", {
			domain: row.domain,
			organizationId: row.organizationId,
			removed: customer.map((record) => record.content),
		});
	}
	return await syncEmailDomainDmarc(row);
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
	const current = emailDomainVerification(row);
	const recordChecks = await checkDomainRecords(row);
	try {
		const status = await emailProvider().getDomainIdentityStatus(row.domain);
		const next = status.verified
			? EmailDomainStatus.VERIFIED
			: status.dkim === "failed"
				? EmailDomainStatus.FAILED
				: current === EmailDomainStatus.VERIFIED
					? EmailDomainStatus.FAILED
					: EmailDomainStatus.PENDING;
		if (current === EmailDomainStatus.VERIFIED && next !== current) {
			logger.warn("Email domain stopped verifying", {
				domain: row.domain,
				organizationId: row.organizationId,
			});
		}
		const [updated] = await db
			.update(tables.emailDomain)
			.set({
				...verificationUpdate(row, next),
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
	await emailProvider().deleteDomainIdentity(row.domain, {
		tenant: tenantName(row.organizationId),
	});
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
