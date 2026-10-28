import type {
	DnsProvider as DnsProviderKind,
	DnsRecordType,
} from "@meetploy/db";

export type DnsProviderId = DnsProviderKind;

/** A record as Ploy stores it: relative name, `@` for the apex. */
export interface DesiredRecord {
	name: string;
	type: DnsRecordType;
	content: string;
	ttl: number;
	priority: number | null;
	flattenCname: boolean;
}

/** A resource record set as authoritative providers model it. */
export interface Rrset {
	/** Fully qualified, trailing dot included. */
	name: string;
	/** Upper-case record type, e.g. `A`, `CNAME`. */
	type: string;
	ttl: number;
	rrdatas: string[];
}

export interface ProvisionedZone {
	/** Provider handle for the zone. */
	zoneRef: string;
	nameservers: string[];
}

export interface ProvisionZoneInput {
	domain: string;
	organizationId: string;
	domainId: string;
}

export interface SyncRecordsInput {
	zoneRef: string;
	domain: string;
	records: DesiredRecord[];
}

/**
 * The authoritative DNS plane behind a Ploy-managed domain. Postgres stays the
 * source of truth for records; a provider is the thing that answers queries,
 * either by reading Postgres directly (self-hosted resolver) or by being
 * programmed with the desired record set (managed zone).
 */
export interface DnsProvider {
	id: DnsProviderId;
	provisionZone: (input: ProvisionZoneInput) => Promise<ProvisionedZone>;
	deleteZone: (zoneRef: string, domain: string) => Promise<void>;
	nameservers: (zoneRef: string) => Promise<string[]>;
	syncRecords: (input: SyncRecordsInput) => Promise<void>;
}

export class DnsProviderError extends Error {
	public constructor(
		message: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = "DnsProviderError";
	}
}
