import { diffRrsets, toRrsets, type DesiredZone } from "@/records.js";
import { DnsProviderError } from "@/types.js";

import { DnsProvider as DnsProviderKind } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import {
	failureMessage,
	listRrsets,
	projectId,
	request,
	requestOk,
	submitChange,
	zonePath,
	type ManagedZone,
} from "./google-cloud-dns-api.js";
import {
	delegationNameservers,
	setApexNameservers,
} from "./google-cloud-dns-nameservers.js";

import type { RrsetChange } from "@/records.js";
import type {
	DnsProvider,
	ProvisionZoneInput,
	ProvisionedZone,
	SyncRecordsInput,
} from "@/types.js";

/** Statuses meaning the zone changed under us: re-read it and try again. */
const STALE_STATE_STATUSES = new Set([409, 412]);

/**
 * Zone names allow only lowercase letters, digits and dashes, while domain ids
 * are case-mixed. Hex keeps the mapping one-to-one, so two domains can never
 * resolve to the same zone.
 */
export function zoneName(domainId: string): string {
	return `ploy-${Buffer.from(domainId, "utf8").toString("hex")}`;
}

/** Delegation targets are written without the root dot registrars reject. */
function withoutRootDot(nameservers: string[]): string[] {
	return nameservers.map((ns) => ns.replace(/\.$/, ""));
}

/**
 * The zone as its owner delegates to it: branded nameserver names when they
 * are configured and resolve, the zone's own Google names otherwise. The apex
 * NS and SOA are rewritten to match, so the zone reports the names the
 * registrar lists.
 */
async function provisioned(
	zone: ManagedZone,
	domain: string,
): Promise<ProvisionedZone> {
	const nameservers = await delegationNameservers(
		withoutRootDot(zone.nameServers ?? []),
	);
	if (nameservers.length > 0) {
		await setApexNameservers(zone.name, domain, nameservers);
	}

	return { zoneRef: zone.name, nameservers };
}

async function reconcile(
	zoneRef: string,
	domain: string,
	desired: DesiredZone,
): Promise<RrsetChange> {
	const current = await listRrsets(zoneRef);
	const change = diffRrsets(
		current,
		desired.rrsets,
		domain,
		desired.unresolved.map(({ name }) => name),
	);
	await submitChange(zoneRef, change);

	return change;
}

function isStaleState(error: unknown): boolean {
	return (
		error instanceof DnsProviderError &&
		error.status !== undefined &&
		STALE_STATE_STATUSES.has(error.status)
	);
}

/**
 * A managed DNS zone as the authoritative plane. Postgres remains the source
 * of truth; every sync reconciles the zone's record sets to match it.
 */
export const googleCloudDnsProvider: DnsProvider = {
	id: DnsProviderKind.GOOGLE_CLOUD_DNS,

	async provisionZone({
		domain,
		domainId,
	}: ProvisionZoneInput): Promise<ProvisionedZone> {
		const name = zoneName(domainId);
		const dnsName = `${domain}.`;
		const { status, body } = await request<ManagedZone>(
			`/projects/${projectId()}/managedZones`,
			{
				method: "POST",
				body: {
					name,
					dnsName,
					visibility: "public",
					description: `Ploy-managed zone for ${domain}`,
				},
			},
		);

		if (status === 409) {
			const existing = await requestOk<ManagedZone>(zonePath(name));
			if (existing.dnsName !== dnsName) {
				logger.error("DNS zone name is taken by another domain", {
					domain,
					name,
					existingDnsName: existing.dnsName,
				});
				throw new DnsProviderError("The DNS zone could not be created", 409);
			}

			logger.info("DNS zone already exists, reusing it", { domain, name });

			return await provisioned(existing, domain);
		}

		if (status < 200 || status >= 300 || !body) {
			throw new DnsProviderError(failureMessage(status), status);
		}

		return await provisioned(body, domain);
	},

	async deleteZone(zoneRef: string, domain: string): Promise<void> {
		const current = await listRrsets(zoneRef).catch((error: unknown) => {
			if (error instanceof DnsProviderError && error.status === 404) {
				return null;
			}
			throw error;
		});

		if (current === null) {
			return;
		}

		await submitChange(zoneRef, diffRrsets(current, [], domain));

		const { status } = await request(zonePath(zoneRef), { method: "DELETE" });
		if (status !== 404 && (status < 200 || status >= 300)) {
			throw new DnsProviderError(failureMessage(status), status);
		}
	},

	/** The apex NS the zone reports, which is what its owner delegates to. */
	async nameservers(zoneRef: string): Promise<string[]> {
		const zone = await requestOk<ManagedZone>(zonePath(zoneRef));
		const apexNs = (await listRrsets(zoneRef)).find(
			(rrset) => rrset.name === zone.dnsName && rrset.type === "NS",
		);

		return withoutRootDot(apexNs?.rrdatas ?? zone.nameServers ?? []);
	},

	async syncRecords({
		zoneRef,
		domain,
		records,
	}: SyncRecordsInput): Promise<void> {
		const desired = await toRrsets(domain, records);

		let change: RrsetChange;

		try {
			change = await reconcile(zoneRef, domain, desired);
		} catch (error) {
			if (!isStaleState(error)) {
				throw error;
			}

			logger.info("DNS zone changed during sync, retrying", { domain });
			change = await reconcile(zoneRef, domain, desired);
		}

		logger.debug("Synced DNS zone", {
			domain,
			zoneRef,
			additions: change.additions.length,
			deletions: change.deletions.length,
		});

		const [unresolved] = desired.unresolved;
		if (unresolved) {
			throw new DnsProviderError(
				`Could not resolve ${unresolved.target} for the apex CNAME record`,
			);
		}
	},
};
