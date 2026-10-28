import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";

import { isPrivateIpAddress } from "@meetploy/shared";

import {
	clampTtl,
	dnsRecordKey,
	normalizeHostname,
	toAbsoluteName,
	type DnsRecordCandidate,
	type ImportableDnsRecordType,
} from "./records.js";

/**
 * The subset of `node:dns/promises` Resolver used by the scanner, kept narrow so
 * tests can substitute a fake.
 */
export interface DnsQueryClient {
	resolveNs: (hostname: string) => Promise<string[]>;
	resolve4: (
		hostname: string,
		options: { ttl: true },
	) => Promise<{ address: string; ttl: number }[]>;
	resolve6: (
		hostname: string,
		options: { ttl: true },
	) => Promise<{ address: string; ttl: number }[]>;
	resolveCname: (hostname: string) => Promise<string[]>;
	resolveMx: (
		hostname: string,
	) => Promise<{ exchange: string; priority: number }[]>;
	resolveTxt: (hostname: string) => Promise<string[][]>;
	resolveCaa: (hostname: string) => Promise<CaaAnswer[]>;
	resolveSrv: (hostname: string) => Promise<SrvAnswer[]>;
	cancel: () => void;
}

interface CaaAnswer {
	critical: number;
	issue?: string;
	issuewild?: string;
	iodef?: string;
	contactemail?: string;
	contactphone?: string;
}

interface SrvAnswer {
	priority: number;
	weight: number;
	port: number;
	name: string;
}

export interface DnsClientFactory {
	/** A resolver using the host's recursive DNS configuration. */
	recursive: (timeoutMs: number) => DnsQueryClient;
	/** A resolver that only talks to the given (already vetted) server IPs. */
	direct: (servers: string[], timeoutMs: number) => DnsQueryClient;
}

/**
 * Backs every query with its own `Resolver`: many concurrent queries on one
 * c-ares channel time out en masse, while separate channels answer normally.
 * `cancel()` aborts every query still in flight.
 */
function createNodeClient(
	servers: string[] | null,
	timeoutMs: number,
): DnsQueryClient {
	const active = new Set<Resolver>();
	const query = async <T>(run: (resolver: Resolver) => Promise<T>) => {
		const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
		if (servers) {
			resolver.setServers(servers);
		}
		active.add(resolver);
		try {
			return await run(resolver);
		} finally {
			active.delete(resolver);
		}
	};
	return {
		resolveNs: (host) => query((r) => r.resolveNs(host)),
		resolve4: (host, options) => query((r) => r.resolve4(host, options)),
		resolve6: (host, options) => query((r) => r.resolve6(host, options)),
		resolveCname: (host) => query((r) => r.resolveCname(host)),
		resolveMx: (host) => query((r) => r.resolveMx(host)),
		resolveTxt: (host) => query((r) => r.resolveTxt(host)),
		resolveCaa: (host) => query((r) => r.resolveCaa(host)),
		resolveSrv: (host) => query((r) => r.resolveSrv(host)),
		cancel: () => {
			for (const resolver of active) {
				resolver.cancel();
			}
		},
	};
}

export const nodeDnsClientFactory: DnsClientFactory = {
	recursive: (timeoutMs) => createNodeClient(null, timeoutMs),
	direct: (servers, timeoutMs) => createNodeClient(servers, timeoutMs),
};

/** DNS error codes that mean "the name or type has no data", not a failure. */
const NO_DATA_CODES = new Set(["ENODATA", "ENOTFOUND", "NOTFOUND"]);

function isNoData(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		typeof error.code === "string" &&
		NO_DATA_CODES.has(error.code)
	);
}

const APEX_TYPES: ImportableDnsRecordType[] = ["a", "aaaa", "mx", "txt", "caa"];
const HOST_TYPES: ImportableDnsRecordType[] = ["a", "aaaa", "mx", "txt"];
const UNDERSCORE_TYPES: ImportableDnsRecordType[] = ["txt"];

/** Common hostnames probed below the apex (AXFR is almost always refused). */
export const PROBED_HOSTS = [
	"www",
	"mail",
	"autodiscover",
	"ftp",
	"webmail",
	"smtp",
	"imap",
	"pop",
	"email",
	"send",
	"mg",
	"mta-sts",
	"blog",
	"shop",
	"store",
	"status",
	"help",
	"support",
	"docs",
	"app",
	"api",
];

export const PROBED_DKIM_SELECTORS = [
	"google",
	"selector1",
	"selector2",
	"k1",
	"k2",
	"k3",
	"s1",
	"s2",
	"default",
	"dkim",
	"mail",
	"mandrill",
	"mxvault",
	"zoho",
	"protonmail",
	"protonmail2",
	"protonmail3",
	"fm1",
	"fm2",
	"fm3",
	"sig1",
	"resend",
];

export const PROBED_UNDERSCORE_NAMES = [
	"_dmarc",
	"_mta-sts",
	"_smtp._tls",
	...PROBED_DKIM_SELECTORS.map((selector) => `${selector}._domainkey`),
];

export const PROBED_SRV_NAMES = [
	"_autodiscover._tcp",
	"_sip._tls",
	"_sipfederationtls._tcp",
	"_caldavs._tcp",
	"_carddavs._tcp",
	"_imaps._tcp",
	"_submission._tcp",
];

interface Probe {
	name: string;
	/** Probe CNAME first; when one exists the other types are skipped. */
	cname: boolean;
	types: ImportableDnsRecordType[];
}

export function buildProbePlan(): Probe[] {
	return [
		{ name: "@", cname: false, types: APEX_TYPES },
		...PROBED_HOSTS.map((name) => ({ name, cname: true, types: HOST_TYPES })),
		...PROBED_UNDERSCORE_NAMES.map((name) => ({
			name,
			cname: true,
			types: UNDERSCORE_TYPES,
		})),
		...PROBED_SRV_NAMES.map((name) => ({
			name,
			cname: false,
			types: ["srv"] as ImportableDnsRecordType[],
		})),
	];
}

export interface ScanLimits {
	/** Timeout for a single DNS query. */
	perQueryTimeoutMs: number;
	/** Wall-clock budget for the whole scan; outstanding queries are cancelled. */
	budgetMs: number;
	/** Stop collecting once this many records were found. */
	maxRecords: number;
	/** Probes in flight at once. */
	concurrency: number;
	/** Nameserver hostnames / addresses to use at most. */
	maxNameservers: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
	perQueryTimeoutMs: 2000,
	budgetMs: 15000,
	maxRecords: 200,
	concurrency: 6,
	maxNameservers: 4,
};

/**
 * Find the nameservers currently delegated for `domain`, walking up to the
 * enclosing zone when `domain` is not itself a zone cut. Uses the recursive
 * resolver; returns lowercased hostnames, or [] when nothing answers.
 */
export async function lookupNameservers(
	domain: string,
	factory: DnsClientFactory = nodeDnsClientFactory,
	timeoutMs = DEFAULT_SCAN_LIMITS.perQueryTimeoutMs,
): Promise<string[]> {
	const client = factory.recursive(timeoutMs);
	const labels = normalizeHostname(domain).split(".");
	for (let i = 0; i <= labels.length - 2; i++) {
		const name = labels.slice(i).join(".");
		const nameservers = await client.resolveNs(name).catch(() => []);
		if (nameservers.length > 0) {
			return [...new Set(nameservers.map(normalizeHostname))].sort();
		}
	}
	return [];
}

export interface NameserverAddresses {
	addresses: string[];
	/** Nameservers that only resolved to private / non-public addresses. */
	rejected: string[];
}

/**
 * Resolve nameserver hostnames to public IP addresses. The nameserver set is
 * user-controlled (anyone can point NS at an internal hostname), so addresses
 * in private, loopback, link-local, CGNAT or metadata ranges are dropped.
 */
export async function resolveNameserverAddresses(
	nameservers: string[],
	factory: DnsClientFactory = nodeDnsClientFactory,
	limits: Pick<
		ScanLimits,
		"perQueryTimeoutMs" | "maxNameservers"
	> = DEFAULT_SCAN_LIMITS,
): Promise<NameserverAddresses> {
	const client = factory.recursive(limits.perQueryTimeoutMs);
	const addresses = new Set<string>();
	const rejected: string[] = [];

	for (const nameserver of nameservers.slice(0, limits.maxNameservers)) {
		let resolved = (
			await client.resolve4(nameserver, { ttl: true }).catch(() => [])
		).map((answer) => answer.address);
		if (resolved.length === 0) {
			resolved = (
				await client.resolve6(nameserver, { ttl: true }).catch(() => [])
			).map((answer) => answer.address);
		}
		const usable = resolved.filter((address) => !isPrivateIpAddress(address));
		if (resolved.length > 0 && usable.length === 0) {
			rejected.push(nameserver);
		}
		for (const address of usable) {
			addresses.add(address);
		}
	}

	return {
		addresses: [...addresses].slice(0, limits.maxNameservers),
		rejected,
	};
}

export interface ScanResult {
	nameservers: string[];
	/** Number of server IPs actually queried. */
	queriedServers: number;
	records: DnsRecordCandidate[];
	/** The record cap or time budget cut the scan short. */
	truncated: boolean;
	/** Queries that failed for reasons other than "no such record". */
	failedQueries: number;
	totalQueries: number;
	/** Nameservers skipped because they resolve to non-public addresses. */
	rejectedNameservers: string[];
	/** Wildcard owners detected ("*", "*._domainkey"); their answers are omitted. */
	wildcards: string[];
}

function wildcardKey(record: DnsRecordCandidate): string {
	return dnsRecordKey({ ...record, name: "*" });
}

async function queryType(
	client: DnsQueryClient,
	fqdn: string,
	name: string,
	type: ImportableDnsRecordType,
): Promise<DnsRecordCandidate[]> {
	const base = { name, priority: null };
	switch (type) {
		case "a":
		case "aaaa": {
			const answers =
				type === "a"
					? await client.resolve4(fqdn, { ttl: true })
					: await client.resolve6(fqdn, { ttl: true });
			return answers.map((answer) => ({
				...base,
				type,
				content: answer.address,
				ttl: clampTtl(answer.ttl),
			}));
		}
		case "cname":
			return (await client.resolveCname(fqdn)).map((target) => ({
				...base,
				type,
				content: normalizeHostname(target),
				ttl: clampTtl(null),
			}));
		case "mx":
			return (await client.resolveMx(fqdn)).map((answer) => ({
				...base,
				type,
				content: normalizeHostname(answer.exchange) || ".",
				priority: answer.priority,
				ttl: clampTtl(null),
			}));
		case "txt":
			return (await client.resolveTxt(fqdn)).map((chunks) => ({
				...base,
				type,
				content: chunks.join(""),
				ttl: clampTtl(null),
			}));
		case "caa":
			return (await client.resolveCaa(fqdn)).flatMap((answer) => {
				const { critical, ...tags } = answer;
				return Object.entries(tags)
					.filter(([tag, value]) => tag !== "type" && value !== undefined)
					.map(([tag, value]) => ({
						...base,
						type,
						content: `${critical} ${tag} ${String(value)}`,
						ttl: clampTtl(null),
					}));
			});
		case "srv":
			return (await client.resolveSrv(fqdn)).map((answer) => ({
				...base,
				type,
				content: `${answer.priority} ${answer.weight} ${answer.port} ${normalizeHostname(answer.name) || "."}`,
				priority: answer.priority,
				ttl: clampTtl(null),
			}));
		default:
			return [];
	}
}

/**
 * Discover the records a domain currently serves by asking its authoritative
 * nameservers directly (not a recursive resolver, so nothing is cached or
 * rewritten). Zone transfers are almost always refused, so a curated list of
 * common names is probed instead.
 *
 * Pass `nameservers` to scan a specific set (e.g. the provider a domain used
 * before switching to Ploy); otherwise the currently delegated set is used.
 */
export async function scanDnsRecords(
	zone: string,
	options: {
		nameservers?: string[];
		factory?: DnsClientFactory;
		limits?: Partial<ScanLimits>;
	} = {},
): Promise<ScanResult> {
	const factory = options.factory ?? nodeDnsClientFactory;
	const limits = { ...DEFAULT_SCAN_LIMITS, ...options.limits };
	const apex = normalizeHostname(zone);

	const nameservers = (
		options.nameservers ?? (await lookupNameservers(apex, factory))
	)
		.map(normalizeHostname)
		.slice(0, limits.maxNameservers);
	const { addresses, rejected } = await resolveNameserverAddresses(
		nameservers,
		factory,
		limits,
	);

	const result: ScanResult = {
		nameservers,
		queriedServers: addresses.length,
		records: [],
		truncated: false,
		failedQueries: 0,
		totalQueries: 0,
		rejectedNameservers: rejected,
		wildcards: [],
	};
	if (addresses.length === 0) {
		return result;
	}

	const client = factory.direct(addresses, limits.perQueryTimeoutMs);
	const deadline = Date.now() + limits.budgetMs;
	let expired = false;
	const timer = setTimeout(() => {
		expired = true;
		client.cancel();
	}, limits.budgetMs);
	const seen = new Set<string>();

	const run = async (
		fqdn: string,
		name: string,
		type: ImportableDnsRecordType,
	) => {
		if (expired || Date.now() > deadline) {
			result.truncated = true;
			return [];
		}
		result.totalQueries++;
		try {
			return await queryType(client, fqdn, name, type);
		} catch (error) {
			if (!isNoData(error)) {
				result.failedQueries++;
			}
			return [];
		}
	};

	const collect = (records: DnsRecordCandidate[]) => {
		for (const record of records) {
			const key = dnsRecordKey(record);
			if (seen.has(key)) {
				continue;
			}
			if (result.records.length >= limits.maxRecords) {
				result.truncated = true;
				return;
			}
			seen.add(key);
			result.records.push(record);
		}
	};

	const lookupProbe = async (probe: Probe) => {
		const fqdn = toAbsoluteName(probe.name, apex);
		if (probe.cname) {
			const cnames = await run(fqdn, probe.name, "cname");
			if (cnames.length > 0) {
				return cnames;
			}
		}
		const answers = await Promise.all(
			probe.types.map((type) => run(fqdn, probe.name, type)),
		);
		return answers.flat();
	};

	// A wildcard answers for every probed name. Ploy cannot host wildcard
	// records, so answers synthesized from one are dropped instead of being
	// offered as dozens of look-alike records.
	const wildcardLabel = `ploy-probe-${randomBytes(6).toString("hex")}`;
	const [hostWildcard, dkimWildcard] = await Promise.all(
		[
			{ name: wildcardLabel, cname: true, types: HOST_TYPES },
			{
				name: `${wildcardLabel}._domainkey`,
				cname: true,
				types: UNDERSCORE_TYPES,
			},
		].map(
			async (probe) => new Set((await lookupProbe(probe)).map(wildcardKey)),
		),
	);
	if (hostWildcard.size > 0) {
		result.wildcards.push("*");
	}
	if (dkimWildcard.size > 0) {
		result.wildcards.push("*._domainkey");
	}
	const fromWildcard = (record: DnsRecordCandidate) =>
		record.name !== "@" &&
		(hostWildcard.has(wildcardKey(record)) ||
			(record.name.endsWith("._domainkey") &&
				dkimWildcard.has(wildcardKey(record))));

	const probeName = async (probe: Probe) => {
		collect((await lookupProbe(probe)).filter((r) => !fromWildcard(r)));
	};

	const queue = buildProbePlan();
	const workers = Array.from({ length: limits.concurrency }, async () => {
		for (let probe = queue.shift(); probe; probe = queue.shift()) {
			if (result.records.length >= limits.maxRecords) {
				result.truncated = true;
				return;
			}
			await probeName(probe);
		}
	});
	await Promise.all(workers);
	clearTimeout(timer);

	result.records.sort(
		(a, b) =>
			(a.name === "@" ? -1 : 0) - (b.name === "@" ? -1 : 0) ||
			a.name.localeCompare(b.name) ||
			a.type.localeCompare(b.type),
	);
	return result;
}
