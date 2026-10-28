import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DnsRecordType } from "@meetploy/db";

import { googleCloudDnsProvider } from "./google-cloud-dns.js";

import type { DesiredRecord } from "@/types.js";

vi.mock("google-auth-library", () => ({
	GoogleAuth: class {
		public getAccessToken() {
			return Promise.resolve("test-token");
		}
	},
}));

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
			nameservers: ["ns-a.example.net.", "ns-b.example.net."],
		});
		expect(calls[0].method).toBe("POST");
		expect(calls[0].body).toMatchObject({
			name: "ploy-dom1",
			dnsName: "example.com.",
			visibility: "public",
		});
	});

	it("reuses an existing zone when creation conflicts", async () => {
		mockFetch((call) =>
			call.method === "POST"
				? respond(409, { error: { message: "alreadyExists" } })
				: respond(200, { name: "ploy-dom1", nameServers: ["ns-a."] }),
		);

		const zone = await googleCloudDnsProvider.provisionZone(zoneInput);

		expect(zone).toEqual({ zoneRef: "ploy-dom1", nameservers: ["ns-a."] });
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
			googleCloudDnsProvider.deleteZone("ploy-dom1"),
		).resolves.toBeUndefined();
	});
});
