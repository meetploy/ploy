import { GoogleAuth } from "google-auth-library";

import { chunkChange, type RrsetChange } from "@/records.js";
import { DnsProviderError } from "@/types.js";

import { logger } from "@meetploy/logger";

import type { Rrset } from "@/types.js";

const API_BASE = "https://dns.googleapis.com/dns/v1";
const SCOPE = "https://www.googleapis.com/auth/ndev.clouddns.readwrite";
const REQUEST_TIMEOUT_MS = 15_000;

export interface ManagedZone {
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
export function projectId(): string {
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
export function failureMessage(status: number): string {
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

export async function request<T>(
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

export async function requestOk<T>(
	path: string,
	init: RequestInit = {},
): Promise<T> {
	const { status, body } = await request<T>(path, init);

	if (status < 200 || status >= 300) {
		throw new DnsProviderError(failureMessage(status), status);
	}

	return body as T;
}

export function zonePath(zoneRef: string, project = projectId()): string {
	return `/projects/${project}/managedZones/${zoneRef}`;
}

export async function listRrsets(
	zoneRef: string,
	project?: string,
): Promise<Rrset[]> {
	const rrsets: Rrset[] = [];
	let pageToken: string | undefined;

	do {
		const query = pageToken
			? `?pageToken=${encodeURIComponent(pageToken)}`
			: "";
		const page = await requestOk<RrsetsResponse>(
			`${zonePath(zoneRef, project)}/rrsets${query}`,
		);
		rrsets.push(...(page.rrsets ?? []));
		pageToken = page.nextPageToken;
	} while (pageToken);

	return rrsets;
}

export async function submitChange(
	zoneRef: string,
	change: RrsetChange,
	project?: string,
): Promise<void> {
	for (const { additions, deletions } of chunkChange(change)) {
		await requestOk(`${zonePath(zoneRef, project)}/changes`, {
			method: "POST",
			body: { additions, deletions },
		});
	}
}
