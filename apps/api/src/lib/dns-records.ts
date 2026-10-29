import { z } from "zod";

import { db, DnsProvider, DnsRecordType, tables } from "@meetploy/db";
import { queueDomainSync } from "@meetploy/dns";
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
}

interface ConflictCandidate {
	name: string;
	type: string;
	flattenCname?: boolean;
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
 */
export function getDnsRecordConflict(
	record: ConflictCandidate,
	existingAtName: { type: string; flattenCname?: boolean }[],
	exclusiveCname = false,
): string | null {
	const { type } = record;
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

/** Insert validated records for a domain; the single write path for dns_record. */
export async function insertDnsRecords(
	domain: { id: string; domain: string },
	inputs: CreateDnsRecordInput[],
) {
	if (inputs.length === 0) {
		return [];
	}

	const records = await db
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
	const byName = new Map<string, { type: string; flattenCname?: boolean }[]>();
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
		nameserver.endsWith(`.ns.${normalizeHostname(customDomain)}`)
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
 * Records the previous provider still serves that Ploy does not. An address
 * record (A/AAAA/CNAME) only counts as missing when Ploy has no address record
 * at that name at all, so deliberately re-pointing a name at Ploy is not
 * reported.
 */
export function findRecordsMissingInPloy(
	previous: DnsRecordCandidate[],
	ploy: ExistingDnsRecord[],
): DnsRecordCandidate[] {
	const ployKeys = new Set(ploy.map(dnsRecordKey));
	const namesWithAddress = new Set(
		ploy
			.filter((record) => ADDRESS_TYPES.has(record.type))
			.map((record) => record.name.toLowerCase()),
	);
	return previous.filter((record) => {
		if (ployKeys.has(dnsRecordKey(record))) {
			return false;
		}
		return !(
			ADDRESS_TYPES.has(record.type) && namesWithAddress.has(record.name)
		);
	});
}
