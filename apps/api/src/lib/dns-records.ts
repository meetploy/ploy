import { z } from "zod";

import { db, DnsProvider, DnsRecordType, inArray, tables } from "@meetploy/db";
import {
	isBrandedNameserver,
	isDmarcRecord,
	queueDomainSync,
} from "@meetploy/dns";
import { syncZoneDmarc } from "@meetploy/email";
import { logger } from "@meetploy/logger";
import {
	dnsRecordKey,
	lookupNameservers,
	normalizeHostname,
	type DnsRecordCandidate,
} from "@meetploy/tools/dns-import";

export const dnsRecordNameSchema = z
	.string()
	.min(1)
	.refine((val) => val === "@" || /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(val), {
		message: "Invalid subdomain format. Use '@' for apex domain.",
	});

export const dnsRecordTypeSchema = z.enum([
	"a",
	"aaaa",
	"cname",
	"txt",
	"mx",
	"ns",
	"srv",
	"caa",
]);

/**
 * Record type as written by a caller, in any case: the email API and most DNS
 * tooling use upper case ("TXT"), records are stored lower case.
 */
export const dnsRecordTypeInputSchema = z
	.string()
	.transform((type) => type.toLowerCase())
	.pipe(dnsRecordTypeSchema);

export const createDnsRecordSchema = z.object({
	name: dnsRecordNameSchema,
	type: dnsRecordTypeInputSchema,
	content: z.string().min(1),
	ttl: z.number().min(60).max(86400).default(3600),
	priority: z.number().optional(),
	flattenCname: z.boolean().default(false),
	proxied: z.boolean().default(false),
});

export type CreateDnsRecordInput = z.infer<typeof createDnsRecordSchema>;

interface ExistingDnsRecord {
	name: string;
	type: string;
	content: string;
	priority: number | null;
	flattenCname?: boolean;
	emailDomainId?: string | null;
}

interface ConflictCandidate {
	name: string;
	type: string;
	content?: string;
	flattenCname?: boolean;
}

interface RecordAtName {
	type: string;
	content?: string;
	flattenCname?: boolean;
	/** Set on records Ploy Email writes for an email domain. */
	emailDomainId?: string | null;
}

export const DUPLICATE_DMARC_ERROR =
	"A DMARC record already exists at this name. Edit it instead: receivers ignore DMARC when a name has more than one.";

/**
 * A DMARC record may not join another DMARC record of the customer's at its
 * name. Ploy Email's default DMARC record does not count: the customer's
 * record replaces it (see `replaceManagedDmarc`).
 */
function isDuplicateDmarc(
	record: { type: string; content?: string },
	existingAtName: RecordAtName[],
): boolean {
	return (
		record.content !== undefined &&
		isDmarcRecord({ type: record.type, content: record.content }) &&
		existingAtName.some(
			(r) =>
				!r.emailDomainId &&
				r.content !== undefined &&
				isDmarcRecord({ type: r.type, content: r.content }),
		)
	);
}

/**
 * Managed zones enforce the DNS rule that a CNAME owns its name outright and
 * cannot sit at the apex, so those domains get the strict CNAME checks.
 */
export function requiresExclusiveCname(domain: {
	dnsProvider: DnsProvider;
}): boolean {
	return domain.dnsProvider === DnsProvider.GOOGLE_CLOUD_DNS;
}

function isPlainCname(record: { type: string; flattenCname?: boolean }) {
	return record.type === "cname" && !record.flattenCname;
}

/**
 * CNAME coexistence rules shared by manual record creation and imports.
 * Returns the reason a record cannot be added next to `existing` records at
 * the same name, or null when it can. With `exclusiveCname`, an unflattened
 * CNAME may not share its name with anything and may not sit at the apex.
 * A name also holds at most one customer DMARC record.
 */
export function getDnsRecordConflict(
	record: ConflictCandidate,
	existingAtName: RecordAtName[],
	exclusiveCname = false,
): string | null {
	const { type } = record;
	if (isDuplicateDmarc(record, existingAtName)) {
		return DUPLICATE_DMARC_ERROR;
	}
	if (
		type === "cname" &&
		existingAtName.some((r) => r.type === "a" || r.type === "aaaa")
	) {
		return "Cannot create CNAME record: A or AAAA records exist at this name";
	}
	if (
		(type === "a" || type === "aaaa") &&
		existingAtName.some((r) => r.type === "cname")
	) {
		return "Cannot create A/AAAA record: CNAME record exists at this name";
	}
	if (!exclusiveCname) {
		return null;
	}
	if (isPlainCname(record) && record.name === "@") {
		return "Apex CNAME records must use CNAME flattening";
	}
	if (isPlainCname(record) && existingAtName.length > 0) {
		return "Cannot create CNAME record: other records exist at this name";
	}
	if (existingAtName.some(isPlainCname)) {
		return "Cannot create record: a CNAME record exists at this name";
	}
	return null;
}

export function getFlattenCnameError(input: {
	name: string;
	type: string;
	flattenCname: boolean;
}): string | null {
	if (input.flattenCname && (input.name !== "@" || input.type !== "cname")) {
		return "CNAME flattening is only available for apex CNAME records";
	}
	return null;
}

/**
 * Removes the default DMARC records Ploy Email wrote at `names`, so the
 * customer's own DMARC record there takes over. Email domain rewrites leave a
 * name alone once it has a customer DMARC record.
 */
export async function replaceManagedDmarc(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	domainId: string,
	names: string[],
): Promise<string[]> {
	if (names.length === 0) {
		return [];
	}
	const managed = (
		await tx.query.dnsRecord.findMany({
			where: {
				organizationDomainId: { eq: domainId },
				name: { in: names },
				type: DnsRecordType.TXT,
				emailDomainId: { isNotNull: true },
			},
		})
	).filter(isDmarcRecord);
	if (managed.length === 0) {
		return [];
	}
	await tx.delete(tables.dnsRecord).where(
		inArray(
			tables.dnsRecord.id,
			managed.map((record) => record.id),
		),
	);
	return managed.map((record) => record.name);
}

/**
 * Detaches a Ploy Email DMARC record the customer edited, so it is theirs
 * from now on and email domain rewrites no longer replace it.
 */
export function dmarcOwnershipUpdate(record: {
	type: string;
	content: string;
	emailDomainId: string | null;
}): { emailDomainId?: null } {
	return record.emailDomainId !== null && isDmarcRecord(record)
		? { emailDomainId: null }
		: {};
}

/** Insert validated records for a domain; the single write path for dns_record. */
export async function insertDnsRecords(
	domain: { id: string; domain: string; organizationId: string },
	inputs: CreateDnsRecordInput[],
) {
	if (inputs.length === 0) {
		return [];
	}

	const { records, replacedDmarc } = await db.transaction(async (tx) => {
		const replaced = await replaceManagedDmarc(
			tx,
			domain.id,
			inputs
				.filter((input) => isDmarcRecord(input))
				.map((input) => input.name.toLowerCase()),
		);
		const inserted = await tx
			.insert(tables.dnsRecord)
			.values(
				inputs.map((input) => ({
					organizationDomainId: domain.id,
					name: input.name.toLowerCase(),
					type: DnsRecordType[
						input.type.toUpperCase() as keyof typeof DnsRecordType
					],
					content: input.content,
					ttl: input.ttl,
					priority: input.priority ?? null,
					flattenCname: input.flattenCname,
					ployRouting: false,
					proxied: input.proxied,
				})),
			)
			.returning();
		return { records: inserted, replacedDmarc: replaced };
	});

	if (replacedDmarc.length > 0) {
		logger.info("Customer DMARC record replaced Ploy Email's default", {
			domainId: domain.id,
			domain: domain.domain,
			names: replacedDmarc,
		});
	}

	await syncZoneDmarc(domain);
	queueDomainSync(domain.id);

	for (const record of records) {
		logger.info("DNS record created", {
			domainId: domain.id,
			domain: domain.domain,
			name: record.name,
			type: record.type,
		});
	}

	return records;
}

export type ImportCandidateStatus = "new" | "exists" | "conflict" | "invalid";

export interface ClassifiedImportCandidate extends DnsRecordCandidate {
	status: ImportCandidateStatus;
	reason: string | null;
}

/**
 * Decide, for each candidate, whether importing it would create a new record,
 * duplicate an existing one, or break the same rules as manual creation.
 * Candidates are evaluated in order, so a later candidate also conflicts with
 * an earlier one that is going to be created. Exact duplicates within the
 * candidate list are dropped.
 */
export function classifyImportCandidates(
	existing: ExistingDnsRecord[],
	candidates: DnsRecordCandidate[],
	exclusiveCname = false,
): ClassifiedImportCandidate[] {
	const existingKeys = new Set(existing.map(dnsRecordKey));
	const byName = new Map<string, RecordAtName[]>();
	for (const record of existing) {
		const name = record.name.toLowerCase();
		byName.set(name, [...(byName.get(name) ?? []), record]);
	}

	const seen = new Set<string>();
	const classified: ClassifiedImportCandidate[] = [];
	for (const candidate of candidates) {
		const record = { ...candidate, name: candidate.name.toLowerCase() };
		const key = dnsRecordKey(record);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);

		const parsed = createDnsRecordSchema.safeParse({
			...record,
			priority: record.priority ?? undefined,
		});
		if (!parsed.success) {
			classified.push({
				...record,
				status: "invalid",
				reason: parsed.error.issues[0]?.message ?? "Invalid record",
			});
			continue;
		}

		if (existingKeys.has(key)) {
			classified.push({
				...record,
				status: "exists",
				reason: "Already in Ploy",
			});
			continue;
		}

		const atName = byName.get(record.name) ?? [];
		const conflict = getDnsRecordConflict(record, atName, exclusiveCname);
		if (conflict) {
			classified.push({ ...record, status: "conflict", reason: conflict });
			continue;
		}

		byName.set(record.name, [...atName, record]);
		classified.push({ ...record, status: "new", reason: null });
	}
	return classified;
}

function isPloyNameserver(nameserver: string, assigned: string[]): boolean {
	const customDomain = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	return (
		assigned.some((ns) => normalizeHostname(ns) === nameserver) ||
		nameserver.endsWith(`.ns.${normalizeHostname(customDomain)}`) ||
		isBrandedNameserver(nameserver)
	);
}

/**
 * The domain's currently delegated nameservers, excluding Ploy's own. Empty
 * once the domain already points at Ploy (or when nothing answers).
 */
export async function lookupExternalNameservers(
	domain: string,
	assignedNameservers: string[] | null,
): Promise<string[]> {
	const nameservers = await lookupNameservers(domain);
	return nameservers.filter(
		(ns) => !isPloyNameserver(ns, assignedNameservers ?? []),
	);
}

const ADDRESS_TYPES = new Set(["a", "aaaa", "cname"]);

/**
 * Records the previous provider still serves that Ploy does not. Records that
 * belong to a setup the user replaced in Ploy are not reported:
 * - an address record (A/AAAA/CNAME) only counts as missing when Ploy has no
 *   address record at that name, so re-pointing a name at Ploy is deliberate;
 * - an MX only counts as missing when Ploy has no MX at that name, so moving
 *   mail elsewhere does not bring the old mail servers back;
 * - an SPF TXT only counts as missing when Ploy has neither an SPF TXT nor an
 *   MX at that name, because SPF describes the mail setup that was replaced.
 * Registrars often keep answering with leftovers such as email forwarding
 * after the domain moved away, which the user cannot remove there.
 */
export function findRecordsMissingInPloy(
	previous: DnsRecordCandidate[],
	ploy: ExistingDnsRecord[],
): DnsRecordCandidate[] {
	const ployKeys = new Set(ploy.map(dnsRecordKey));
	const namesWith = (match: (record: ExistingDnsRecord) => boolean) =>
		new Set(ploy.filter(match).map((record) => record.name.toLowerCase()));
	const namesWithAddress = namesWith((record) =>
		ADDRESS_TYPES.has(record.type),
	);
	const namesWithMx = namesWith((record) => record.type === "mx");
	const namesWithSpf = namesWith(isSpfRecord);
	return previous.filter((record) => {
		if (ployKeys.has(dnsRecordKey(record))) {
			return false;
		}
		const name = record.name.toLowerCase();
		if (ADDRESS_TYPES.has(record.type)) {
			return !namesWithAddress.has(name);
		}
		if (record.type === "mx") {
			return !namesWithMx.has(name);
		}
		if (isSpfRecord(record)) {
			return !namesWithSpf.has(name) && !namesWithMx.has(name);
		}
		return true;
	});
}

function isSpfRecord(record: { type: string; content: string }): boolean {
	return (
		record.type === "txt" && /^"?v=spf1(\s|"|$)/i.test(record.content.trim())
	);
}
