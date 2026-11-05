import { createHash } from "node:crypto";

import { db, DnsManagementMode, DnsRecordType } from "@meetploy/db";

import type { PublicationOperation } from "./serving-publication-attempt.js";
import type {
	PlannedPublication,
	PublicationFamily,
} from "./serving-publication.js";

function fqdn(name: string, zone: string): string {
	const value = name.toLowerCase().replace(/\.$/, "");
	if (!value || value === "@") {
		return zone;
	}
	return value === zone || value.endsWith(`.${zone}`)
		? value
		: `${value}.${zone}`;
}

/** Reads only address/alias intent, never ownership tokens, TXT or provider credentials. */
export async function readPlannedServingPublication(
	hostname: string,
	plannedFamilies: readonly PublicationFamily[],
	transitionRetentionMs: number,
	ownerOrganizationId?: string,
	operation?: PublicationOperation,
): Promise<PlannedPublication> {
	if (plannedFamilies.includes("ipv6")) {
		operation?.requireIpv6();
	}
	try {
		const labels = hostname.toLowerCase().split(".");
		const suffixes = labels
			.slice(0, -1)
			.map((_label, index) => labels.slice(index).join("."));
		const zones = await db.query.organizationDomain.findMany({
			where: {
				domain: { in: suffixes },
				dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			},
			columns: {
				id: true,
				domain: true,
				dnsRevision: true,
				dnsSyncedRevision: true,
				nsVerified: true,
				organizationId: true,
			},
			with: {
				dnsRecords: {
					where: {
						type: {
							in: [DnsRecordType.A, DnsRecordType.AAAA, DnsRecordType.CNAME],
						},
					},
					columns: {
						id: true,
						name: true,
						type: true,
						content: true,
						ttl: true,
						flattenCname: true,
						ployRouting: true,
						proxied: true,
					},
				},
			},
		});
		const families = new Set<PublicationFamily>(plannedFamilies);
		const aliases = new Set<string>();
		const intent: unknown[] = [];
		let proxied = false;
		let known = true;
		let retentionMs = transitionRetentionMs;
		for (const zone of zones) {
			if (!zone.nsVerified && zone.organizationId !== ownerOrganizationId) {
				continue;
			}
			for (const record of zone.dnsRecords) {
				const name = fqdn(record.name, zone.domain);
				if (
					name !== hostname &&
					!(name.startsWith("*.") && hostname.endsWith(name.slice(1)))
				) {
					continue;
				}
				if (record.type === DnsRecordType.AAAA || record.proxied) {
					operation?.requireIpv6();
				}
				known &&= zone.nsVerified;
				intent.push({
					nsVerified: zone.nsVerified,
					zoneId: zone.id,
					revision: zone.dnsRevision,
					syncedRevision: zone.dnsSyncedRevision,
					...record,
				});
				proxied ||= record.proxied;
				retentionMs = Math.max(retentionMs, record.ttl * 1000);
				if (record.type === DnsRecordType.A) {
					families.add("ipv4");
				}
				if (record.type === DnsRecordType.AAAA) {
					families.add("ipv6");
				}
				if (record.type === DnsRecordType.CNAME) {
					aliases.add(record.content.toLowerCase().replace(/\.$/, ""));
				}
			}
		}
		const digest = createHash("sha256")
			.update(
				JSON.stringify({
					plannedFamilies: [...families].sort(),
					intent: intent.map((item) => JSON.stringify(item)).sort(),
				}),
			)
			.digest("hex");
		return {
			known,
			families: [...families].sort(),
			aliasTargets: [...aliases].sort(),
			proxied,
			digest,
			retentionMs,
		};
	} finally {
		operation?.closed();
	}
}
