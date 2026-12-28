import { getSWRCache } from "@meetploy/cache";
import { db } from "@meetploy/db";

import type { DnsRecordType } from "@meetploy/db";

export interface OrganizationDomainRecord {
	id: string;
	domain: string;
	organizationId: string;
	dnsManagementMode: string;
	dnsProvider: string;
	nsVerified: boolean;
	assignedNameservers: string[] | null;
}

export interface DnsRecordEntry {
	id: string;
	name: string;
	type: string;
	content: string;
	ttl: number;
	priority: number | null;
	flattenCname: boolean;
	ployRouting: boolean;
	projectId: string | null;
	branch: string | null;
	proxied: boolean;
}

function getDnsResolverCacheSeconds() {
	return {
		freshSeconds: process.env.DNS_RESOLVER_FRESH_SECONDS
			? Number(process.env.DNS_RESOLVER_FRESH_SECONDS)
			: 10,
		staleSeconds: process.env.DNS_RESOLVER_STALE_SECONDS
			? Number(process.env.DNS_RESOLVER_STALE_SECONDS)
			: 50,
		staleIfErrorSeconds: process.env.DNS_RESOLVER_STALE_IF_ERROR_SECONDS
			? Number(process.env.DNS_RESOLVER_STALE_IF_ERROR_SECONDS)
			: 3600,
	};
}

export async function lookupOrganizationDomain(
	domain: string,
): Promise<OrganizationDomainRecord | null> {
	const normalizedDomain = domain.toLowerCase();
	const orgDomain = await getSWRCache(
		`dns-resolver:organization-domain:v2:${normalizedDomain}`,
		async () =>
			await db.query.organizationDomain.findFirst({
				where: {
					domain: { eq: normalizedDomain },
				},
			}),
		getDnsResolverCacheSeconds(),
	);

	if (!orgDomain) {
		return null;
	}

	return {
		id: orgDomain.id,
		domain: orgDomain.domain,
		organizationId: orgDomain.organizationId,
		dnsManagementMode: orgDomain.dnsManagementMode,
		nsVerified: orgDomain.nsVerified,
		assignedNameservers: orgDomain.assignedNameservers,
		dnsProvider: orgDomain.dnsProvider,
	};
}

export async function lookupDnsRecords(
	organizationDomainId: string,
	name: string,
	typeStr: string,
): Promise<DnsRecordEntry[]> {
	const normalizedName = name.toLowerCase();
	const normalizedType = typeStr.toLowerCase() as DnsRecordType;
	const records = await getSWRCache(
		`dns-resolver:dns-records:${organizationDomainId}:${normalizedName}:${normalizedType}`,
		async () =>
			await db.query.dnsRecord.findMany({
				where: {
					organizationDomainId: { eq: organizationDomainId },
					name: { eq: normalizedName },
					type: { eq: normalizedType },
				},
			}),
		getDnsResolverCacheSeconds(),
	);

	return records.map((r) => ({
		id: r.id,
		name: r.name,
		type: r.type,
		content: r.content,
		ttl: r.ttl,
		priority: r.priority,
		flattenCname: r.flattenCname,
		ployRouting: r.ployRouting,
		projectId: r.projectId,
		branch: r.branch,
		proxied: r.proxied,
	}));
}

export async function lookupAllDnsRecords(
	organizationDomainId: string,
	name: string,
): Promise<DnsRecordEntry[]> {
	const normalizedName = name.toLowerCase();
	const records = await getSWRCache(
		`dns-resolver:all-dns-records:${organizationDomainId}:${normalizedName}`,
		async () =>
			await db.query.dnsRecord.findMany({
				where: {
					organizationDomainId: { eq: organizationDomainId },
					name: { eq: normalizedName },
				},
			}),
		getDnsResolverCacheSeconds(),
	);

	return records.map((r) => ({
		id: r.id,
		name: r.name,
		type: r.type,
		content: r.content,
		ttl: r.ttl,
		priority: r.priority,
		flattenCname: r.flattenCname,
		ployRouting: r.ployRouting,
		projectId: r.projectId,
		branch: r.branch,
		proxied: r.proxied,
	}));
}
