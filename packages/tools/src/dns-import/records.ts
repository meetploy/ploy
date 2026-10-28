export const IMPORTABLE_DNS_RECORD_TYPES = [
	"a",
	"aaaa",
	"cname",
	"txt",
	"mx",
	"ns",
	"srv",
	"caa",
] as const;

export type ImportableDnsRecordType =
	(typeof IMPORTABLE_DNS_RECORD_TYPES)[number];

/**
 * A record found at another DNS provider (or in a zone file), expressed the way
 * Ploy stores it: `name` is relative to the zone ("@" for the apex) and
 * hostnames in `content` carry no trailing dot.
 */
export interface DnsRecordCandidate {
	name: string;
	type: ImportableDnsRecordType;
	content: string;
	ttl: number;
	priority: number | null;
}

export const MIN_IMPORT_TTL = 60;
export const MAX_IMPORT_TTL = 86400;
export const DEFAULT_IMPORT_TTL = 3600;

export function clampTtl(ttl: number | null | undefined): number {
	if (ttl === null || ttl === undefined || !Number.isFinite(ttl)) {
		return DEFAULT_IMPORT_TTL;
	}
	return Math.min(MAX_IMPORT_TTL, Math.max(MIN_IMPORT_TTL, Math.round(ttl)));
}

export function normalizeHostname(host: string): string {
	return host.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Convert a fully-qualified owner name into a zone-relative record name, or
 * null when it lies outside the zone.
 */
export function toRelativeName(fqdn: string, zone: string): string | null {
	const name = normalizeHostname(fqdn);
	const apex = normalizeHostname(zone);
	if (name === apex) {
		return "@";
	}
	if (name.endsWith(`.${apex}`)) {
		return name.slice(0, -(apex.length + 1));
	}
	return null;
}

export function toAbsoluteName(name: string, zone: string): string {
	return name === "@" ? normalizeHostname(zone) : `${name}.${zone}`;
}

const HOSTNAME_CONTENT_TYPES = new Set<ImportableDnsRecordType>([
	"a",
	"aaaa",
	"cname",
	"mx",
	"ns",
	"srv",
]);

/**
 * Identity of a record for de-duplication: two records with the same key are
 * the same record even if their TTLs differ.
 */
export function dnsRecordKey(record: {
	name: string;
	type: string;
	content: string;
	priority: number | null;
}): string {
	const type = record.type.toLowerCase();
	const content = HOSTNAME_CONTENT_TYPES.has(type as ImportableDnsRecordType)
		? normalizeHostname(record.content)
		: record.content;
	const priority = type === "mx" ? (record.priority ?? "") : "";
	return [record.name.toLowerCase(), type, priority, content].join("|");
}
