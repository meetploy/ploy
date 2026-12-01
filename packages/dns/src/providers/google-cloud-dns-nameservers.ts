import dns from "node:dns/promises";

import { diffRrsets } from "@/records.js";

import { logger } from "@meetploy/logger";

import {
	listRrsets,
	requestOk,
	submitChange,
	zonePath,
	type ManagedZone,
} from "./google-cloud-dns-api.js";

import type { Rrset } from "@/types.js";

/**
 * Cloud DNS serves public zones from five nameserver sets (a-e) of four hosts
 * each, and a set only answers for the zones it holds. Branding therefore maps
 * Google hosts to their own twins, `ns-cloud-d2.googledomains.com` becoming
 * `d2.<domain>`, so a zone keeps the exact set Google assigned it.
 */
const GOOGLE_NAMESERVER = /^ns-cloud-([a-z])([1-9])\.googledomains\.com\.?$/i;
const NAMESERVER_SETS = ["a", "b", "c", "d", "e"];
const HOSTS_PER_SET = 2;

/** Nameserver host addresses change rarely; an hour bounds a stale answer. */
const ADDRESS_TTL = 3600;

/**
 * Google's addresses are read from public resolvers: cluster resolvers can
 * drop AAAA answers, which would leave the branded hosts IPv4-only.
 */
const PUBLIC_RESOLVERS = ["8.8.8.8", "1.1.1.1"];

type Resolver = InstanceType<typeof dns.Resolver>;

function publicResolver(): Resolver {
	const resolver = new dns.Resolver();
	resolver.setServers(PUBLIC_RESOLVERS);

	return resolver;
}

/**
 * Domain the branded nameserver hosts live under, e.g. `ns.meetploy.com`.
 * Unset keeps handing out Google's own nameserver names.
 */
export function brandedNameserverDomain(): string | null {
	const domain = process.env.GOOGLE_CLOUD_DNS_NAMESERVER_DOMAIN?.trim()
		.toLowerCase()
		.replace(/\.$/, "");

	return domain || null;
}

/**
 * The branded twin of a Google nameserver, or null for any other host. Only
 * the first two hosts of each set get one: .com and .net zones can only
 * delegate to hosts registered at their registry, and Cloud Domains registers
 * at most 13 per domain. Two per set (10 in total) fits, and two is the minimum
 * registrars accept; every Google host is anycast, so it costs no redundancy
 * that matters.
 */
export function brandedNameserver(
	nameserver: string,
	domain: string,
): string | null {
	const match = GOOGLE_NAMESERVER.exec(nameserver);
	if (!match || Number(match[2]) > HOSTS_PER_SET) {
		return null;
	}

	return `${match[1].toLowerCase()}${match[2]}.${domain}`;
}

export function isBrandedNameserver(nameserver: string): boolean {
	const domain = brandedNameserverDomain();

	return (
		domain !== null &&
		nameserver.toLowerCase().replace(/\.$/, "").endsWith(`.${domain}`)
	);
}

/** Every Google nameserver host that gets a branded twin. */
export function googleNameservers(): string[] {
	return NAMESERVER_SETS.flatMap((set) =>
		Array.from(
			{ length: HOSTS_PER_SET },
			(_, i) => `ns-cloud-${set}${String(i + 1)}.googledomains.com`,
		),
	);
}

async function resolves(host: string): Promise<boolean> {
	try {
		return (await dns.resolve4(host)).length > 0;
	} catch {
		return false;
	}
}

/**
 * The names a zone's owner delegates to. Branded names are only handed out
 * once every one of them resolves, since a registrar pointed at a host without
 * an address takes the domain offline; until then the zone's own Google names
 * are returned, which reach the very same servers.
 */
export async function delegationNameservers(
	nameservers: string[],
): Promise<string[]> {
	const domain = brandedNameserverDomain();
	if (!domain || nameservers.length === 0) {
		return nameservers;
	}

	const names = nameservers
		.map((ns) => brandedNameserver(ns, domain))
		.filter((ns): ns is string => ns !== null);
	if (names.length < HOSTS_PER_SET) {
		logger.warn("Zone nameservers have no branded twin", { nameservers });
		return nameservers;
	}

	const ready = await Promise.all(names.map(resolves));
	if (!ready.every(Boolean)) {
		logger.warn("Branded nameservers do not resolve yet", { names });
		return nameservers;
	}

	return names;
}

/**
 * Point a zone's apex NS and SOA at the names its owner delegates to, so the
 * zone answers with the same nameservers the registrar lists. Cloud DNS keeps
 * serving from the servers it assigned; only the names it reports change.
 */
export async function setApexNameservers(
	zoneRef: string,
	domain: string,
	nameservers: string[],
): Promise<void> {
	const apex = `${domain}.`;
	const rrsets = await listRrsets(zoneRef);
	const ns = rrsets.find((rrset) => rrset.name === apex && rrset.type === "NS");
	const soa = rrsets.find(
		(rrset) => rrset.name === apex && rrset.type === "SOA",
	);
	const targets = nameservers.map((host) => `${host}.`);

	const additions: Rrset[] = [];
	const deletions: Rrset[] = [];

	if (ns && [...ns.rrdatas].sort().join() !== [...targets].sort().join()) {
		deletions.push(ns);
		additions.push({ ...ns, rrdatas: targets });
	}

	if (soa?.rrdatas[0]) {
		const [primary, ...rest] = soa.rrdatas[0].split(" ");
		if (primary !== targets[0]) {
			deletions.push(soa);
			additions.push({ ...soa, rrdatas: [[targets[0], ...rest].join(" ")] });
		}
	}

	if (additions.length > 0) {
		await submitChange(zoneRef, { additions, deletions });
	}
}

/** Addresses a host has, empty when it has none, null when the lookup failed. */
async function lookupAddresses(
	resolver: Resolver,
	host: string,
	type: "A" | "AAAA",
): Promise<string[] | null> {
	try {
		const addresses =
			type === "A"
				? await resolver.resolve4(host)
				: await resolver.resolve6(host);

		return addresses.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === dns.NODATA) {
			return [];
		}

		logger.warn("Could not resolve a Google nameserver", {
			host,
			type,
			error: String(error),
		});
		return null;
	}
}

/**
 * Keep every branded nameserver host answering with the addresses of its
 * Google twin. Google does not promise those addresses never change, so they
 * are re-resolved on a schedule and the dedicated nameserver zone is
 * reconciled to match. A host whose lookup fails keeps the addresses it has:
 * a resolver hiccup must never take a branded nameserver offline.
 */
export async function syncBrandedNameservers(): Promise<void> {
	const domain = brandedNameserverDomain();
	const zoneRef = process.env.GOOGLE_CLOUD_DNS_NAMESERVER_ZONE;
	if (!domain || !zoneRef) {
		return;
	}

	const project = process.env.GOOGLE_CLOUD_DNS_NAMESERVER_PROJECT || undefined;
	const zone = await requestOk<ManagedZone>(zonePath(zoneRef, project));
	if (zone.dnsName !== `${domain}.`) {
		throw new Error(
			`Nameserver zone ${zoneRef} serves ${String(zone.dnsName)}, not ${domain}.`,
		);
	}

	const resolver = publicResolver();
	const hosts = await Promise.all(
		googleNameservers().map(async (host) => {
			const name = `${brandedNameserver(host, domain)}.`;
			const [a, aaaa] = await Promise.all([
				lookupAddresses(resolver, host, "A"),
				lookupAddresses(resolver, host, "AAAA"),
			]);

			return { name, a, aaaa };
		}),
	);

	const desired: Rrset[] = [];
	const unresolved: string[] = [];

	for (const { name, a, aaaa } of hosts) {
		if (a === null || aaaa === null) {
			unresolved.push(name);
			continue;
		}

		for (const [type, rrdatas] of [
			["A", a],
			["AAAA", aaaa],
		] as const) {
			if (rrdatas.length > 0) {
				desired.push({ name, type, ttl: ADDRESS_TTL, rrdatas: [...rrdatas] });
			}
		}
	}

	const current = await listRrsets(zoneRef, project);
	const change = diffRrsets(current, desired, domain, unresolved);

	if (change.additions.length === 0 && change.deletions.length === 0) {
		return;
	}

	await submitChange(zoneRef, change, project);

	logger.info("Updated branded nameserver addresses", {
		domain,
		changed: [
			...new Set(
				[...change.deletions, ...change.additions].map(
					(rrset) => `${rrset.name} ${rrset.type}`,
				),
			),
		],
	});
}
