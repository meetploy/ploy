import { GoogleAuth } from "google-auth-library";

import { diffRrsets, toRrsets } from "@/records.js";
import { DnsProviderError } from "@/types.js";

import { DnsProvider as DnsProviderKind } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type {
	DnsProvider,
	ProvisionZoneInput,
	ProvisionedZone,
	Rrset,
	SyncRecordsInput,
} from "@/types.js";

const API_BASE = "https://dns.googleapis.com/dns/v1";
const SCOPE = "https://www.googleapis.com/auth/ndev.clouddns.readwrite";

interface ManagedZone {
	name: string;
	nameServers?: string[];
}

interface RrsetsResponse {
	rrsets?: Rrset[];
	nextPageToken?: string;
}

/**
 * Project that holds customer zones. A dedicated project keeps customer zones
 * apart from the platform's own; it falls back to the platform project.
 */
function projectId(): string {
	const project =
		process.env.GOOGLE_CLOUD_DNS_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
	if (!project) {
		throw new DnsProviderError(
			"GOOGLE_CLOUD_DNS_PROJECT or GOOGLE_CLOUD_PROJECT must be configured",
		);
	}

	return project;
}

/**
 * Service account credentials, base64-encoded JSON. Read per call so a
 * rotated secret is picked up without a restart.
 */
function credentials(): Record<string, unknown> | undefined {
	const raw = process.env.GOOGLE_CLOUD_DNS_CREDENTIALS;
	if (!raw) {
		return undefined;
	}

	try {
		return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Record<
			string,
			unknown
		>;
	} catch {
		throw new DnsProviderError(
			"GOOGLE_CLOUD_DNS_CREDENTIALS is not valid base64-encoded JSON",
		);
	}
}

async function accessToken(): Promise<string> {
	const auth = new GoogleAuth({
		scopes: [SCOPE],
		credentials: credentials(),
	});

	const token = await auth.getAccessToken();
	if (!token) {
		throw new DnsProviderError("Could not obtain a DNS API access token");
	}

	return token;
}

async function request<T>(
	path: string,
	init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: T | null }> {
	const token = await accessToken();
	const response = await fetch(`${API_BASE}${path}`, {
		method: init.method ?? "GET",
		headers: {
			authorization: `Bearer ${token}`,
			...(init.body ? { "content-type": "application/json" } : {}),
		},
		body: init.body ? JSON.stringify(init.body) : undefined,
	});

	const text = await response.text();
	const body = text ? (JSON.parse(text) as T) : null;

	return { status: response.status, body };
}

async function requestOk<T>(
	path: string,
	init: { method?: string; body?: unknown } = {},
): Promise<T> {
	const { status, body } = await request<T>(path, init);

	if (status < 200 || status >= 300) {
		throw new DnsProviderError(
			`DNS API ${init.method ?? "GET"} ${path} failed with ${String(status)}`,
			status,
		);
	}

	return body as T;
}

function zonePath(zoneRef: string): string {
	return `/projects/${projectId()}/managedZones/${zoneRef}`;
}

function zoneName(domainId: string): string {
	return `ploy-${domainId.toLowerCase()}`;
}

async function listRrsets(zoneRef: string): Promise<Rrset[]> {
	const rrsets: Rrset[] = [];
	let pageToken: string | undefined;

	do {
		const query = pageToken ? `?pageToken=${pageToken}` : "";
		const page = await requestOk<RrsetsResponse>(
			`${zonePath(zoneRef)}/rrsets${query}`,
		);
		rrsets.push(...(page.rrsets ?? []));
		pageToken = page.nextPageToken;
	} while (pageToken);

	return rrsets;
}

async function submitChange(
	zoneRef: string,
	additions: Rrset[],
	deletions: Rrset[],
): Promise<void> {
	if (additions.length === 0 && deletions.length === 0) {
		return;
	}

	await requestOk(`${zonePath(zoneRef)}/changes`, {
		method: "POST",
		body: { additions, deletions },
	});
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
		const { status, body } = await request<ManagedZone>(
			`/projects/${projectId()}/managedZones`,
			{
				method: "POST",
				body: {
					name,
					dnsName: `${domain}.`,
					visibility: "public",
					description: `Ploy-managed zone for ${domain}`,
				},
			},
		);

		if (status === 409) {
			logger.info("DNS zone already exists, reusing it", { domain, name });
			const existing = await requestOk<ManagedZone>(zonePath(name));

			return { zoneRef: name, nameservers: existing.nameServers ?? [] };
		}

		if (status < 200 || status >= 300 || !body) {
			throw new DnsProviderError(
				`Could not create the DNS zone for ${domain} (${String(status)})`,
				status,
			);
		}

		return { zoneRef: body.name, nameservers: body.nameServers ?? [] };
	},

	async deleteZone(zoneRef: string): Promise<void> {
		const current = await listRrsets(zoneRef).catch((error: unknown) => {
			if (error instanceof DnsProviderError && error.status === 404) {
				return null;
			}
			throw error;
		});

		if (current === null) {
			return;
		}

		const { deletions } = diffRrsets(current, []);
		await submitChange(zoneRef, [], deletions);

		const { status } = await request(zonePath(zoneRef), { method: "DELETE" });
		if (status !== 404 && (status < 200 || status >= 300)) {
			throw new DnsProviderError(
				`Could not delete the DNS zone ${zoneRef} (${String(status)})`,
				status,
			);
		}
	},

	async nameservers(zoneRef: string): Promise<string[]> {
		const zone = await requestOk<ManagedZone>(zonePath(zoneRef));

		return zone.nameServers ?? [];
	},

	async syncRecords({
		zoneRef,
		domain,
		records,
	}: SyncRecordsInput): Promise<void> {
		const desired = await toRrsets(domain, records);
		const current = await listRrsets(zoneRef);
		const { additions, deletions } = diffRrsets(current, desired);

		await submitChange(zoneRef, additions, deletions);

		logger.debug("Synced DNS zone", {
			domain,
			zoneRef,
			additions: additions.length,
			deletions: deletions.length,
		});
	},
};
