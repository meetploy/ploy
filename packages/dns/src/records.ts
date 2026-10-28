import { DnsRecordType } from "@meetploy/db";

import { FLATTENED_TTL, resolveFlattened } from "./flatten.js";

import type { DesiredRecord, Rrset } from "./types.js";

/** Record types the provider owns at the zone apex and we never write. */
const PROVIDER_OWNED_TYPES = new Set(["NS", "SOA"]);

function fqdn(name: string, domain: string): string {
	return name === "@" ? `${domain}.` : `${name}.${domain}.`;
}

function quoteTxt(content: string): string {
	return `"${content.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function rrdata(record: DesiredRecord): string | null {
	switch (record.type) {
		case DnsRecordType.A:
		case DnsRecordType.AAAA:
			return record.content;
		case DnsRecordType.CNAME:
		case DnsRecordType.NS:
			return record.content.endsWith(".")
				? record.content
				: `${record.content}.`;
		case DnsRecordType.TXT:
			return quoteTxt(record.content);
		case DnsRecordType.MX: {
			const exchange = record.content.endsWith(".")
				? record.content
				: `${record.content}.`;
			return `${record.priority ?? 10} ${exchange}`;
		}
		case DnsRecordType.SRV:
		case DnsRecordType.CAA:
			return record.content;
		default:
			return null;
	}
}

function key(name: string, type: string): string {
	return `${name}|${type}`;
}

function sameRrset(a: Rrset, b: Rrset): boolean {
	return (
		a.ttl === b.ttl &&
		a.rrdatas.length === b.rrdatas.length &&
		[...a.rrdatas].sort().join(",") === [...b.rrdatas].sort().join(",")
	);
}

/**
 * Translate Ploy's record rows into provider record sets.
 *
 * Apex `flattenCname` records have no provider equivalent, so they are
 * resolved here and written as plain A/AAAA sets. Apex NS and SOA belong to
 * the provider and are skipped.
 */
export async function toRrsets(
	domain: string,
	records: DesiredRecord[],
): Promise<Rrset[]> {
	const grouped = new Map<string, Rrset>();

	const add = (name: string, type: string, ttl: number, data: string) => {
		if (name === `${domain}.` && PROVIDER_OWNED_TYPES.has(type)) {
			return;
		}

		const existing = grouped.get(key(name, type));
		if (existing) {
			existing.ttl = Math.min(existing.ttl, ttl);
			if (!existing.rrdatas.includes(data)) {
				existing.rrdatas.push(data);
			}
			return;
		}

		grouped.set(key(name, type), { name, type, ttl, rrdatas: [data] });
	};

	for (const record of records) {
		const name = fqdn(record.name, domain);

		if (record.type === DnsRecordType.CNAME && record.flattenCname) {
			const { a, aaaa } = await resolveFlattened(record.content);
			for (const address of a) {
				add(name, "A", FLATTENED_TTL, address);
			}
			for (const address of aaaa) {
				add(name, "AAAA", FLATTENED_TTL, address);
			}
			continue;
		}

		const data = rrdata(record);
		if (data === null) {
			continue;
		}

		add(name, record.type.toUpperCase(), record.ttl, data);
	}

	return [...grouped.values()].map((rrset) => ({
		...rrset,
		rrdatas: [...rrset.rrdatas].sort(),
	}));
}

/**
 * Diff current provider state against the desired state. A replaced record set
 * appears in both lists, which is how providers model an in-place change.
 */
export function diffRrsets(
	current: Rrset[],
	desired: Rrset[],
): { additions: Rrset[]; deletions: Rrset[] } {
	const currentByKey = new Map(
		current
			.filter((rrset) => !PROVIDER_OWNED_TYPES.has(rrset.type))
			.map((rrset) => [key(rrset.name, rrset.type), rrset]),
	);
	const desiredByKey = new Map(
		desired.map((rrset) => [key(rrset.name, rrset.type), rrset]),
	);

	const additions: Rrset[] = [];
	const deletions: Rrset[] = [];

	for (const [rrsetKey, want] of desiredByKey) {
		const have = currentByKey.get(rrsetKey);
		if (!have) {
			additions.push(want);
			continue;
		}

		if (!sameRrset(have, want)) {
			deletions.push(have);
			additions.push(want);
		}
	}

	for (const [rrsetKey, have] of currentByKey) {
		if (!desiredByKey.has(rrsetKey)) {
			deletions.push(have);
		}
	}

	return { additions, deletions };
}
