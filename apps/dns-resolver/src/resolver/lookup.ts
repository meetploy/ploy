import { db, DomainVerificationStatus, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { DnsRecordType } from "@meetploy/db";

export interface OrganizationDomainRecord {
	id: string;
	domain: string;
	organizationId: string;
	dnsManagementMode: string;
	nsVerified: boolean;
	assignedNameservers: string[] | null;
}

// Auto-verify domain when DNS traffic arrives (fire-and-forget)
export function autoVerifyDomain(domainId: string, domain: string): void {
	// Fire-and-forget - don't await, don't block DNS resolution
	db.update(tables.organizationDomain)
		.set({
			nsVerified: true,
			nsVerifiedAt: new Date(),
			verificationStatus: DomainVerificationStatus.VERIFIED,
			verifiedAt: new Date(),
		})
		.where(eq(tables.organizationDomain.id, domainId))
		.then(() => {
			logger.info("Auto-verified domain via DNS traffic", { domainId, domain });
		})
		.catch((err: unknown) => {
			logger.error("Failed to auto-verify domain", {
				domainId,
				domain,
				err: String(err),
			});
		});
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
		assignedNameservers: orgDomain.assignedNameservers,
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
