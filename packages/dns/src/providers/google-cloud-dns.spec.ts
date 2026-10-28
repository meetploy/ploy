import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DnsRecordType } from "@meetploy/db";

import { googleCloudDnsProvider, zoneName } from "./google-cloud-dns.js";

import type { DesiredRecord, Rrset } from "@/types.js";

let authClients = 0;

vi.mock("../flatten.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	resolveFlattened: vi.fn(async () => {
		throw new Error("queryA ESERVFAIL broken.example.net");
	}),
}));

vi.mock("google-auth-library", () => ({
	GoogleAuth: class {
		public constructor() {
			authClients++;
		}

		public getAccessToken() {
			return Promise.resolve("test-token");
		}
	},
}));

const apexNs: Rrset = {
	name: "example.com.",
	type: "NS",
	ttl: 21600,
	rrdatas: ["ns-a.example.net."],
};

const apexSoa: Rrset = {
	name: "example.com.",
	type: "SOA",
	ttl: 21600,
	rrdatas: ["ns-a.example.net. admin. 1 21600 3600 259200 300"],
};

const subNs: Rrset = {
	name: "sub.example.com.",
	type: "NS",
	ttl: 3600,
	rrdatas: ["ns1.other.net."],
};

interface Call {
	url: string;
	method: string;
	body: unknown;
}

let calls: Call[] = [];

function respond(status: number, body: unknown): Response {
	return new Response(body === null ? "" : JSON.stringify(body), { status });
}

function mockFetch(
	handler: (call: Call) => Response,
): ReturnType<typeof vi.fn> {
	const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
		const call: Call = {
			url: String(url),
			method: init?.method ?? "GET",
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		};
		calls.push(call);

		return Promise.resolve(handler(call));
	});

	vi.stubGlobal("fetch", fetchMock);

	return fetchMock as unknown as ReturnType<typeof vi.fn>;
}

const zoneInput = {
	domain: "example.com",
	organizationId: "org1",
	domainId: "dom1",
};

describe("googleCloudDnsProvider", () => {
	beforeEach(() => {
		calls = [];
		process.env.GOOGLE_CLOUD_PROJECT = "ploy-test";
		process.env.GOOGLE_CLOUD_DNS_CREDENTIALS = "";
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		delete process.env.GOOGLE_CLOUD_PROJECT;
		delete process.env.GOOGLE_CLOUD_DNS_PROJECT;
		delete process.env.GOOGLE_CLOUD_DNS_CREDENTIALS;
	});

	it("creates zones in the dedicated DNS project when configured", async () => {
		process.env.GOOGLE_CLOUD_DNS_PROJECT = "ploy-customers";
		mockFetch(() => respond(200, { name: "ploy-dom1", nameServers: [] }));

		await googleCloudDnsProvider.provisionZone(zoneInput);

		expect(calls[0].url).toContain("/projects/ploy-customers/managedZones");
	});

	it("creates a zone and returns its nameservers", async () => {
		mockFetch(() =>
			respond(200, {
				name: "ploy-dom1",
				nameServers: ["ns-a.example.net.", "ns-b.example.net."],
			}),
		);

		const zone = await googleCloudDnsProvider.provisionZone(zoneInput);

		expect(zone).toEqual({
			zoneRef: "ploy-dom1",
			nameservers: ["ns-a.example.net", "ns-b.example.net"],
		});
		expect(calls[0].method).toBe("POST");
		expect(calls[0].body).toMatchObject({
			name: zoneName("dom1"),
			dnsName: "example.com.",
			visibility: "public",
		});
	});

	it("names zones one-to-one for ids that differ only in case", () => {
		expect(zoneName("abcDEF")).not.toBe(zoneName("ABCdef"));
		expect(zoneName("00028SvOpirgeNoOrLhT")).toMatch(/^[a-z][a-z0-9-]{0,62}$/);
	});

	it("reuses an existing zone when creation conflicts", async () => {
		mockFetch((call) =>
			call.method === "POST"
				? respond(409, { error: { message: "alreadyExists" } })
				: respond(200, {
						name: zoneName("dom1"),
						dnsName: "example.com.",
						nameServers: ["ns-a."],
					}),
		);

		const zone = await googleCloudDnsProvider.provisionZone(zoneInput);

		expect(zone).toEqual({ zoneRef: zoneName("dom1"), nameservers: ["ns-a"] });
	});

	it("refuses to reuse a conflicting zone that serves another domain", async () => {
		mockFetch((call) =>
			call.method === "POST"
				? respond(409, { error: { message: "alreadyExists" } })
				: respond(200, {
						name: zoneName("dom1"),
						dnsName: "victim.example.",
						nameServers: ["ns-a."],
					}),
		);

		await expect(
			googleCloudDnsProvider.provisionZone(zoneInput),
		).rejects.toThrow("could not be created");
	});

	it("submits one change with the record sets that differ", async () => {
		mockFetch((call) => {
			if (call.url.endsWith("/rrsets")) {
				return respond(200, {
					rrsets: [
						{
							name: "example.com.",
							type: "NS",
							ttl: 21600,
							rrdatas: ["ns-a.example.net."],
						},
						{
							name: "old.example.com.",
							type: "A",
							ttl: 300,
							rrdatas: ["203.0.113.9"],
						},
					],
				});
			}

			return respond(200, {});
		});

		const records: DesiredRecord[] = [
			{
				name: "www",
				type: DnsRecordType.A,
				content: "203.0.113.1",
				ttl: 300,
				priority: null,
				flattenCname: false,
			},
		];

		await googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records,
		});

		const change = calls.find((call) => call.url.endsWith("/changes"));
		expect(change?.body).toEqual({
			additions: [
				{
					name: "www.example.com.",
					type: "A",
					ttl: 300,
					rrdatas: ["203.0.113.1"],
				},
			],
			deletions: [
				{
					name: "old.example.com.",
					type: "A",
					ttl: 300,
					rrdatas: ["203.0.113.9"],
				},
			],
		});
	});

	it("submits no change when the zone already matches", async () => {
		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, {
						rrsets: [
							{
								name: "www.example.com.",
								type: "A",
								ttl: 300,
								rrdatas: ["203.0.113.1"],
							},
						],
					})
				: respond(200, {}),
		);

		await googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records: [
				{
					name: "www",
					type: DnsRecordType.A,
					content: "203.0.113.1",
					ttl: 300,
					priority: null,
					flattenCname: false,
				},
			],
		});

		expect(calls.some((call) => call.url.endsWith("/changes"))).toBe(false);
	});

	it("treats a missing zone as already deleted", async () => {
		mockFetch(() => respond(404, { error: { message: "notFound" } }));

		await expect(
			googleCloudDnsProvider.deleteZone("ploy-dom1", "example.com"),
		).resolves.toBeUndefined();
	});

	it("leaves an existing subdomain delegation alone on sync", async () => {
		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, { rrsets: [apexNs, subNs] })
				: respond(409, { error: { message: "alreadyExists" } }),
		);

		await googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records: [
				{
					name: "sub",
					type: DnsRecordType.NS,
					content: "ns1.other.net",
					ttl: 3600,
					priority: null,
					flattenCname: false,
				},
			],
		});

		expect(calls.some((call) => call.url.endsWith("/changes"))).toBe(false);
	});

	it("empties a zone down to its apex NS and SOA before deleting it", async () => {
		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, { rrsets: [apexNs, apexSoa, subNs] })
				: respond(200, {}),
		);

		await googleCloudDnsProvider.deleteZone("ploy-dom1", "example.com");

		const change = calls.find((call) => call.url.endsWith("/changes"));
		expect(change?.body).toEqual({ additions: [], deletions: [subNs] });
		expect(calls.at(-1)?.method).toBe("DELETE");
	});

	it("splits changes over the per-change limit", async () => {
		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, { rrsets: [] })
				: respond(200, {}),
		);

		await googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records: Array.from({ length: 250 }, (_, i) => ({
				name: `host${String(i)}`,
				type: DnsRecordType.A,
				content: "203.0.113.1",
				ttl: 300,
				priority: null,
				flattenCname: false,
			})),
		});

		const changes = calls.filter((call) => call.url.endsWith("/changes"));
		expect(
			changes.map(
				(call) => (call.body as { additions: unknown[] }).additions.length,
			),
		).toEqual([100, 100, 50]);
	});

	it("re-reads the zone and retries once when it changed underneath", async () => {
		let changeAttempts = 0;
		mockFetch((call) => {
			if (call.url.endsWith("/rrsets")) {
				return respond(200, { rrsets: [] });
			}
			changeAttempts++;
			return changeAttempts === 1
				? respond(412, { error: { message: "conditionNotMet" } })
				: respond(200, {});
		});

		await googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records: [
				{
					name: "www",
					type: DnsRecordType.A,
					content: "203.0.113.1",
					ttl: 300,
					priority: null,
					flattenCname: false,
				},
			],
		});

		expect(changeAttempts).toBe(2);
		expect(calls.filter((call) => call.url.endsWith("/rrsets"))).toHaveLength(
			2,
		);
	});

	it("reports failures without the API path or provider details", async () => {
		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, { rrsets: [] })
				: respond(400, { error: { message: "Invalid value for rrdata" } }),
		);

		const sync = googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records: [
				{
					name: "www",
					type: DnsRecordType.A,
					content: "203.0.113.1",
					ttl: 300,
					priority: null,
					flattenCname: false,
				},
			],
		});

		await expect(sync).rejects.toThrow(
			"The DNS service rejected the record update (400)",
		);
		await expect(sync).rejects.not.toThrow(/projects|managedZones/);
	});

	it("applies other changes but keeps apex addresses when flattening fails", async () => {
		const apexA = {
			name: "example.com.",
			type: "A",
			ttl: 300,
			rrdatas: ["203.0.113.10"],
		};
		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, { rrsets: [apexNs, apexSoa, apexA] })
				: respond(200, {}),
		);

		const sync = googleCloudDnsProvider.syncRecords({
			zoneRef: "ploy-dom1",
			domain: "example.com",
			records: [
				{
					name: "@",
					type: DnsRecordType.CNAME,
					content: "broken.example.net",
					ttl: 300,
					priority: null,
					flattenCname: true,
				},
				{
					name: "www",
					type: DnsRecordType.A,
					content: "203.0.113.1",
					ttl: 300,
					priority: null,
					flattenCname: false,
				},
			],
		});

		await expect(sync).rejects.toThrow(
			"Could not resolve broken.example.net for the apex CNAME record",
		);
		const changes = calls.filter((call) => call.url.endsWith("/changes"));
		expect(changes.map((call) => call.body)).toEqual([
			{
				additions: [
					{
						name: "www.example.com.",
						type: "A",
						ttl: 300,
						rrdatas: ["203.0.113.1"],
					},
				],
				deletions: [],
			},
		]);
	});

	it("bounds every request with a timeout and reuses one auth client", async () => {
		const fetchMock = mockFetch(() =>
			respond(200, { name: "ploy-dom1", nameServers: [] }),
		);

		await googleCloudDnsProvider.nameservers("ploy-dom1");
		await googleCloudDnsProvider.nameservers("ploy-dom1");

		const init = fetchMock.mock.calls[0][1] as RequestInit;
		expect(init.signal).toBeInstanceOf(AbortSignal);
		expect(authClients).toBe(1);
	});
});
