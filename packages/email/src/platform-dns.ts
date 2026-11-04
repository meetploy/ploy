import { GoogleAuth } from "google-auth-library";

import { platformDnsZone } from "@/config.js";

import { logger } from "@meetploy/logger";

import type { EmailDnsRecord } from "@/records.js";

const API_BASE = "https://dns.googleapis.com/dns/v1";
const SCOPE = "https://www.googleapis.com/auth/ndev.clouddns.readwrite";
const TTL_SECONDS = 3600;

interface Rrset {
	name: string;
	type: string;
	ttl: number;
	rrdatas: string[];
}

const auth = new GoogleAuth({ scopes: [SCOPE] });

async function request<T>(
	path: string,
	init: { method?: string; body?: unknown } = {},
): Promise<T> {
	const token = await auth.getAccessToken();
	const response = await fetch(`${API_BASE}${path}`, {
		method: init.method ?? "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
	if (!response.ok) {
		throw new Error(
			`Cloud DNS ${init.method ?? "GET"} ${path} failed (${response.status}): ${await response.text()}`,
		);
	}
	return (await response.json()) as T;
}

function rdata(record: EmailDnsRecord): string {
	if (record.type === "MX") {
		return `${record.priority ?? 10} ${record.value}.`;
	}
	if (record.type === "CNAME") {
		return `${record.value}.`;
	}
	return `"${record.value}"`;
}

/** Groups records into record sets: one per name and type. */
function toRrsets(records: EmailDnsRecord[]): Rrset[] {
	const sets = new Map<string, Rrset>();
	for (const record of records) {
		const key = `${record.name}|${record.type}`;
		const set = sets.get(key) ?? {
			name: `${record.name}.`,
			type: record.type,
			ttl: TTL_SECONDS,
			rrdatas: [],
		};
		set.rrdatas.push(rdata(record));
		sets.set(key, set);
	}
	return [...sets.values()];
}

async function existing(
	base: string,
	set: Pick<Rrset, "name" | "type">,
): Promise<Rrset | null> {
	const query = new URLSearchParams({ name: set.name, type: set.type });
	const result = await request<{ rrsets?: Rrset[] }>(
		`${base}/rrsets?${query.toString()}`,
	);
	return result.rrsets?.[0] ?? null;
}

async function change(
	records: EmailDnsRecord[],
	mode: "upsert" | "delete",
): Promise<void> {
	const zone = platformDnsZone();
	if (!zone) {
		logger.info("EMAIL_DNS_ZONE not set; platform email DNS left unchanged", {
			mode,
			records: records.map((record) => `${record.type} ${record.name}`),
		});
		return;
	}

	const base = `/projects/${zone.project}/managedZones/${zone.zone}`;
	const sets = toRrsets(records);
	const pairs = await Promise.all(
		sets.map(async (set) => ({ set, live: await existing(base, set) })),
	);

	// An upsert leaves record sets that already match alone, so publishing
	// the same records again changes nothing.
	const changed =
		mode === "upsert"
			? pairs.filter(({ set, live }) => !live || !sameRrset(set, live))
			: pairs;
	const additions = mode === "upsert" ? changed.map(({ set }) => set) : [];
	const deletions = changed
		.map(({ live }) => live)
		.filter((set): set is Rrset => set !== null);
	if (additions.length === 0 && deletions.length === 0) {
		return;
	}
	await request(`${base}/changes`, {
		method: "POST",
		body: { additions, deletions },
	});
}

function sameRrset(a: Rrset, b: Rrset): boolean {
	const values = (set: Rrset) => [...set.rrdatas].sort().join("\n");
	return a.ttl === b.ttl && values(a) === values(b);
}

/** Writes an organization's ploy.email records into the platform zone. */
export function publishPlatformRecords(
	records: EmailDnsRecord[],
): Promise<void> {
	return change(records, "upsert");
}

export function removePlatformRecords(
	records: EmailDnsRecord[],
): Promise<void> {
	return change(records, "delete");
}
