import { db } from "./db.js";
import { DnsManagementMode } from "./schema.js";

/**
 * Where a customer hostname served by the public edge comes from. Both the
 * Caddy on-demand TLS check and the Gateway certificate sync use this, so the
 * set of hostnames that may get a certificate cannot drift between the edges.
 */
export type EdgeHostnameSource = "custom_domain" | "organization_dns_record";

export interface EdgeHostname {
	hostname: string;
	source: EdgeHostnameSource;
	/** Set for custom domains so the certificate sync can mark them verified. */
	customDomainId?: string;
	ownerOrganizationId?: string;
}

function recordHostname(name: string, domain: string): string {
	return name === "@" ? domain : `${name}.${domain}`;
}

/**
 * Whether the hostname is an organization domain record that Ploy routes,
 * trying the longest matching Ploy-managed apex first.
 */
async function isOrganizationRoutedHostname(
	hostname: string,
): Promise<boolean> {
	const parts = hostname.split(".");

	for (let i = 0; i < parts.length - 1; i++) {
		const apex = parts.slice(i).join(".");
		const subdomain = i === 0 ? "@" : parts.slice(0, i).join(".");

		const orgDomain = await db.query.organizationDomain.findFirst({
			where: {
				domain: { eq: apex },
				dnsManagementMode: { eq: DnsManagementMode.PLOY_MANAGED },
				nsVerified: true,
			},
		});

		if (!orgDomain) {
			continue;
		}

		const record = await db.query.dnsRecord.findFirst({
			where: {
				organizationDomainId: { eq: orgDomain.id },
				name: { eq: subdomain },
				ployRouting: true,
			},
		});

		if (record) {
			return true;
		}
	}

	return false;
}

/** Whether a customer hostname may be issued a certificate on the edge. */
export async function isEdgeHostnameAllowed(
	hostname: string,
): Promise<boolean> {
	const normalized = hostname.toLowerCase();

	const customDomain = await db.query.customDomain.findFirst({
		where: { domain: { eq: normalized } },
		columns: { id: true },
	});

	if (customDomain) {
		return true;
	}

	return await isOrganizationRoutedHostname(normalized);
}

/** Every customer hostname that should have a certificate on the edge. */
export async function listEdgeHostnames(
	reader: Pick<typeof db, "query"> = db,
): Promise<EdgeHostname[]> {
	const [customDomains, orgDomains] = await Promise.all([
		reader.query.customDomain.findMany({
			columns: { id: true, domain: true },
			with: { project: { columns: { organizationId: true } } },
		}),
		reader.query.organizationDomain.findMany({
			where: {
				dnsManagementMode: { eq: DnsManagementMode.PLOY_MANAGED },
				nsVerified: true,
			},
			columns: { domain: true, organizationId: true },
			with: {
				dnsRecords: {
					where: { ployRouting: true },
					columns: { name: true },
				},
			},
		}),
	]);

	const hostnames = new Map<string, EdgeHostname>();

	for (const orgDomain of orgDomains) {
		for (const record of orgDomain.dnsRecords) {
			const hostname = recordHostname(record.name, orgDomain.domain);
			hostnames.set(hostname, {
				hostname,
				source: "organization_dns_record",
				ownerOrganizationId: orgDomain.organizationId,
			});
		}
	}

	// A custom domain row wins over a routed record for the same name, so the
	// sync can still mark it verified.
	for (const customDomain of customDomains) {
		const hostname = customDomain.domain.toLowerCase();
		hostnames.set(hostname, {
			hostname,
			source: "custom_domain",
			customDomainId: customDomain.id,
			ownerOrganizationId: customDomain.project?.organizationId,
		});
	}

	return [...hostnames.values()];
}
