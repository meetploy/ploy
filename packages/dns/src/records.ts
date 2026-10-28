import { DnsRecordType } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { FLATTENED_TTL, resolveFlattened } from "./flatten.js";

import type { DesiredRecord, Rrset } from "./types.js";

/** Record types the provider owns at the zone apex and we never write. */
const PROVIDER_OWNED_TYPES = new Set(["NS", "SOA"]);

/** Longest character-string a TXT record can carry. */
const TXT_CHUNK_BYTES = 255;

/** Default per-change limits of managed zone APIs. */
export const MAX_CHANGE_ADDITIONS = 100;
export const MAX_CHANGE_DELETIONS = 100;

function fqdn(name: string, domain: string): string {
	return name === "@" ? `${domain}.` : `${name}.${domain}.`;
}

function absolute(host: string): string {
	return host.endsWith(".") ? host : `${host}.`;
}

function quote(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Split into character-strings of at most 255 bytes, never inside a character. */
export function splitTxt(content: string): string[] {
	const chunks: string[] = [];
	let chunk = "";
	let bytes = 0;

	for (const char of content) {
		const size = Buffer.byteLength(char);
		if (bytes + size > TXT_CHUNK_BYTES) {
			chunks.push(chunk);
			chunk = "";
			bytes = 0;
		}
		chunk += char;
		bytes += size;
	}

	chunks.push(chunk);

	return chunks;
}

function caaData(content: string): string | null {
	const [flags, tag, ...rest] = content.trim().split(/\s+/);
	const value = rest.join(" ");
	if (!flags || !tag || !value) {
		return null;
	}

	const quoted =
		value.length >= 2 && value.startsWith('"') && value.endsWith('"')
			? value
			: quote(value);

	return `${flags} ${tag.toLowerCase()} ${quoted}`;
}

function srvData(content: string): string | null {
	const parts = content.trim().split(/\s+/);
	if (parts.length !== 4) {
		return null;
	}

	const [priority, weight, port, target] = parts;

	return `${priority} ${weight} ${port} ${absolute(target)}`;
}

export function rrdata(record: DesiredRecord): string | null {
	switch (record.type) {
		case DnsRecordType.A:
		case DnsRecordType.AAAA:
			return record.content;
		case DnsRecordType.CNAME:
		case DnsRecordType.NS:
			return absolute(record.content);
		case DnsRecordType.TXT:
			return splitTxt(record.content).map(quote).join(" ");
		case DnsRecordType.MX:
			return `${record.priority ?? 10} ${absolute(record.content)}`;
		case DnsRecordType.SRV:
			return srvData(record.content);
		case DnsRecordType.CAA:
			return caaData(record.content);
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

function isProviderOwned(rrset: Rrset, domain: string): boolean {
	return rrset.name === `${domain}.` && PROVIDER_OWNED_TYPES.has(rrset.type);
}

/**
 * Drop CNAME sets a managed zone would reject: one at the apex, or one that
 * shares its name with any other set. The API refuses to create these, so
 * this only guards rows that predate the rule from blocking every change.
 */
function withoutInvalidCnames(domain: string, rrsets: Rrset[]): Rrset[] {
	const typesByName = new Map<string, number>();
	for (const rrset of rrsets) {
		typesByName.set(rrset.name, (typesByName.get(rrset.name) ?? 0) + 1);
	}

	return rrsets.flatMap((rrset) => {
		if (rrset.type !== "CNAME") {
			return [rrset];
		}

		if (rrset.name === `${domain}.` || (typesByName.get(rrset.name) ?? 0) > 1) {
			logger.warn("Skipping a CNAME record set the DNS zone cannot hold", {
				domain,
				name: rrset.name,
			});
			return [];
		}

		return [{ ...rrset, rrdatas: rrset.rrdatas.slice(0, 1) }];
	});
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

	return withoutInvalidCnames(domain, [...grouped.values()]).map((rrset) => ({
		...rrset,
		rrdatas: [...rrset.rrdatas].sort(),
	}));
}

/**
 * Diff current provider state against the desired state. A replaced record set
 * appears in both lists, which is how providers model an in-place change. Only
 * the apex NS and SOA belong to the provider; delegations below it are ours.
 */
export function diffRrsets(
	current: Rrset[],
	desired: Rrset[],
	domain: string,
): { additions: Rrset[]; deletions: Rrset[] } {
	const currentByKey = new Map(
		current
			.filter((rrset) => !isProviderOwned(rrset, domain))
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

export interface RrsetChange {
	additions: Rrset[];
	deletions: Rrset[];
}

/**
 * Split a change into ones within the provider's per-change limits. A replaced
 * set keeps its deletion and addition in the same change, and deletions run
 * before additions so a name is freed before something else takes it.
 */
export function chunkChange(
	{ additions, deletions }: RrsetChange,
	maxAdditions = MAX_CHANGE_ADDITIONS,
	maxDeletions = MAX_CHANGE_DELETIONS,
): RrsetChange[] {
	const added = new Map(
		additions.map((rrset) => [key(rrset.name, rrset.type), rrset]),
	);
	const units: RrsetChange[] = [];
	const replaced: RrsetChange[] = [];

	for (const deletion of deletions) {
		const rrsetKey = key(deletion.name, deletion.type);
		const addition = added.get(rrsetKey);
		if (addition) {
			added.delete(rrsetKey);
			replaced.push({ additions: [addition], deletions: [deletion] });
		} else {
			units.push({ additions: [], deletions: [deletion] });
		}
	}

	units.push(
		...replaced,
		...[...added.values()].map((addition) => ({
			additions: [addition],
			deletions: [],
		})),
	);

	const changes: RrsetChange[] = [];
	let current: RrsetChange = { additions: [], deletions: [] };

	for (const unit of units) {
		if (
			current.additions.length + unit.additions.length > maxAdditions ||
			current.deletions.length + unit.deletions.length > maxDeletions
		) {
			changes.push(current);
			current = { additions: [], deletions: [] };
		}
		current.additions.push(...unit.additions);
		current.deletions.push(...unit.deletions);
	}

	if (current.additions.length > 0 || current.deletions.length > 0) {
		changes.push(current);
	}

	return changes;
}
