import { db } from "@meetploy/db";

import type { DnsRecordType } from "@meetploy/db";

export interface OrganizationDomainRecord {
	id: string;
	domain: string;
	organizationId: string;
	dnsManagementMode: string;
	nsVerified: boolean;
	assignedNs1: string | null;
	assignedNs2: string | null;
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

export async function lookupOrganizationDomain(
	domain: string,
): Promise<OrganizationDomainRecord | null> {
	const orgDomain = await db.query.organizationDomain.findFirst({
		where: {
			domain: { eq: domain.toLowerCase() },
		},
	});

	if (!orgDomain) {
		return null;
	}

	return {
		id: orgDomain.id,
		domain: orgDomain.domain,
		organizationId: orgDomain.organizationId,
		dnsManagementMode: orgDomain.dnsManagementMode,
		nsVerified: orgDomain.nsVerified,
		assignedNs1: orgDomain.assignedNs1,
		assignedNs2: orgDomain.assignedNs2,
	};
}

export async function lookupDnsRecords(
	organizationDomainId: string,
	name: string,
	typeStr: string,
): Promise<DnsRecordEntry[]> {
	const records = await db.query.dnsRecord.findMany({
		where: {
			organizationDomainId: { eq: organizationDomainId },
			name: { eq: name.toLowerCase() },
			type: { eq: typeStr.toLowerCase() as DnsRecordType },
		},
	});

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
	const records = await db.query.dnsRecord.findMany({
		where: {
			organizationDomainId: { eq: organizationDomainId },
			name: { eq: name.toLowerCase() },
		},
	});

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
