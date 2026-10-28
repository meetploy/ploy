import { GoogleAuth } from "google-auth-library";

import {
	chunkChange,
	diffRrsets,
	toRrsets,
	type DesiredZone,
} from "@/records.js";
import { DnsProviderError } from "@/types.js";

import { DnsProvider as DnsProviderKind } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { RrsetChange } from "@/records.js";
import type {
	DnsProvider,
	ProvisionZoneInput,
	ProvisionedZone,
	Rrset,
	SyncRecordsInput,
} from "@/types.js";

const API_BASE = "https://dns.googleapis.com/dns/v1";
const SCOPE = "https://www.googleapis.com/auth/ndev.clouddns.readwrite";
const REQUEST_TIMEOUT_MS = 15_000;

/** Statuses meaning the zone changed under us: re-read it and try again. */
const STALE_STATE_STATUSES = new Set([409, 412]);

interface ManagedZone {
	name: string;
	dnsName?: string;
	nameServers?: string[];
}

interface RrsetsResponse {
	rrsets?: Rrset[];
	nextPageToken?: string;
}

interface RequestInit {
	method?: string;
	body?: unknown;
}

/**
 * Project that holds customer zones. A dedicated project keeps customer zones
 * apart from the platform's own; it falls back to the platform project.
 */
function projectId(): string {
	const project =
		process.env.GOOGLE_CLOUD_DNS_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
	if (!project) {
		throw new Error(
			"GOOGLE_CLOUD_DNS_PROJECT or GOOGLE_CLOUD_PROJECT must be configured",
		);
	}

	return project;
}

/** Service account credentials, base64-encoded JSON. */
function parseCredentials(raw: string): Record<string, unknown> {
	try {
		return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Record<
			string,
			unknown
		>;
	} catch {
		throw new Error(
			"GOOGLE_CLOUD_DNS_CREDENTIALS is not valid base64-encoded JSON",
		);
	}
}

let cachedAuth: { raw: string | undefined; auth: GoogleAuth } | null = null;

/**
 * One auth client per credential value, so tokens are cached between calls
 * while a rotated secret still takes effect without a restart.
 */
function authClient(): GoogleAuth {
	const raw = process.env.GOOGLE_CLOUD_DNS_CREDENTIALS || undefined;
	if (!cachedAuth || cachedAuth.raw !== raw) {
		cachedAuth = {
			raw,
			auth: new GoogleAuth({
				scopes: [SCOPE],
				credentials: raw ? parseCredentials(raw) : undefined,
			}),
		};
	}

	return cachedAuth.auth;
}

async function accessToken(): Promise<string> {
	const token = await authClient().getAccessToken();
	if (!token) {
		throw new DnsProviderError("Could not authenticate with the DNS service");
	}

	return token;
}

/** A failure message that is safe to show the domain's owner. */
function failureMessage(status: number): string {
	if (status === 401 || status === 403) {
		return "Could not authenticate with the DNS service";
	}
	if (status === 404) {
		return "The DNS zone was not found";
	}
	if (status === 429 || status >= 500) {
		return "The DNS service is temporarily unavailable";
	}

	return `The DNS service rejected the record update (${String(status)})`;
}

async function request<T>(
	path: string,
	init: RequestInit = {},
): Promise<{ status: number; body: T | null }> {
	const token = await accessToken();
	const method = init.method ?? "GET";

	let response: Response;
	try {
		response = await fetch(`${API_BASE}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(init.body ? { "content-type": "application/json" } : {}),
			},
			body: init.body ? JSON.stringify(init.body) : undefined,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		logger.warn("DNS API request failed", {
			method,
			path,
			error: String(error),
		});
		throw new DnsProviderError("Could not reach the DNS service");
	}

	const text = await response.text();

	if (!response.ok) {
		logger.warn("DNS API request was rejected", {
			method,
			path,
			status: response.status,
			body: text.slice(0, 2000),
		});

		return { status: response.status, body: null };
	}

	return {
		status: response.status,
		body: text ? (JSON.parse(text) as T) : null,
	};
}

async function requestOk<T>(path: string, init: RequestInit = {}): Promise<T> {
	const { status, body } = await request<T>(path, init);

	if (status < 200 || status >= 300) {
		throw new DnsProviderError(failureMessage(status), status);
	}

	return body as T;
}

function zonePath(zoneRef: string): string {
	return `/projects/${projectId()}/managedZones/${zoneRef}`;
}

/**
 * Zone names allow only lowercase letters, digits and dashes, while domain ids
 * are case-mixed. Hex keeps the mapping one-to-one, so two domains can never
 * resolve to the same zone.
 */
export function zoneName(domainId: string): string {
	return `ploy-${Buffer.from(domainId, "utf8").toString("hex")}`;
}

/** Delegation targets are written without the root dot registrars reject. */
function zoneNameservers(zone: ManagedZone): string[] {
	return (zone.nameServers ?? []).map((ns) => ns.replace(/\.$/, ""));
}

async function listRrsets(zoneRef: string): Promise<Rrset[]> {
	const rrsets: Rrset[] = [];
	let pageToken: string | undefined;

	do {
		const query = pageToken
			? `?pageToken=${encodeURIComponent(pageToken)}`
			: "";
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
	change: RrsetChange,
): Promise<void> {
	for (const { additions, deletions } of chunkChange(change)) {
		await requestOk(`${zonePath(zoneRef)}/changes`, {
			method: "POST",
			body: { additions, deletions },
		});
	}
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

			return { zoneRef: name, nameservers: zoneNameservers(existing) };
		}

		if (status < 200 || status >= 300 || !body) {
			throw new DnsProviderError(failureMessage(status), status);
		}

		return { zoneRef: body.name, nameservers: zoneNameservers(body) };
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

	async nameservers(zoneRef: string): Promise<string[]> {
		const zone = await requestOk<ManagedZone>(zonePath(zoneRef));

		return zoneNameservers(zone);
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
