import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	brandedNameserver,
	delegationNameservers,
	googleNameservers,
	isBrandedNameserver,
	syncBrandedNameservers,
} from "./google-cloud-dns-nameservers.js";
import { googleCloudDnsProvider } from "./google-cloud-dns.js";

import type { Rrset } from "@/types.js";

const lookups = vi.hoisted(() => ({
	resolve4: vi.fn<(host: string) => Promise<string[]>>(),
	resolve6: vi.fn<(host: string) => Promise<string[]>>(),
	servers: vi.fn<(servers: string[]) => void>(),
}));

vi.mock("node:dns/promises", () => ({
	default: {
		resolve4: (host: string) => lookups.resolve4(host),
		resolve6: (host: string) => lookups.resolve6(host),
		Resolver: class {
			public setServers(servers: string[]) {
				lookups.servers(servers);
			}

			public resolve4(host: string) {
				return lookups.resolve4(host);
			}

			public resolve6(host: string) {
				return lookups.resolve6(host);
			}
		},
		NODATA: "ENODATA",
	},
}));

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
	return new Response(JSON.stringify(body), { status });
}

function mockFetch(handler: (call: Call) => Response): void {
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string | URL, init?: RequestInit) => {
			const call: Call = {
				url: String(url),
				method: init?.method ?? "GET",
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			};
			calls.push(call);

			return Promise.resolve(handler(call));
		}),
	);
}

function lookupError(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** `ns-cloud-c2.googledomains.com` → `203.0.113.32`, a stable fake address. */
function googleAddress(host: string): string {
	const match = /^ns-cloud-([a-e])([1-4])\./.exec(host);
	if (!match) {
		throw lookupError("ENOTFOUND");
	}

	return `203.0.113.${String(match[1].charCodeAt(0) - 96)}${match[2]}`;
}

const DOMAIN = "ns.ploy.test";

function changes(): Call[] {
	return calls.filter((call) => call.url.endsWith("/changes"));
}

describe("branded nameservers", () => {
	beforeEach(() => {
		calls = [];
		process.env.GOOGLE_CLOUD_PROJECT = "ploy-test";
		process.env.GOOGLE_CLOUD_DNS_NAMESERVER_DOMAIN = DOMAIN;
		lookups.resolve4.mockImplementation(async (host) =>
			host.endsWith(`.${DOMAIN}`) ? ["192.0.2.1"] : [googleAddress(host)],
		);
		lookups.resolve6.mockRejectedValue(lookupError("ENODATA"));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.resetAllMocks();
		delete process.env.GOOGLE_CLOUD_PROJECT;
		delete process.env.GOOGLE_CLOUD_DNS_NAMESERVER_DOMAIN;
		delete process.env.GOOGLE_CLOUD_DNS_NAMESERVER_ZONE;
		delete process.env.GOOGLE_CLOUD_DNS_NAMESERVER_PROJECT;
	});

	it("maps the first two hosts of each set to their branded twins", () => {
		expect(brandedNameserver("ns-cloud-d2.googledomains.com.", DOMAIN)).toBe(
			"d2.ns.ploy.test",
		);
		expect(
			brandedNameserver("ns-cloud-d3.googledomains.com", DOMAIN),
		).toBeNull();
		expect(brandedNameserver("ns1.example.net", DOMAIN)).toBeNull();
		expect(googleNameservers()).toHaveLength(10);
		expect(isBrandedNameserver("A1.NS.PLOY.TEST.")).toBe(true);
		expect(isBrandedNameserver("ns-cloud-a1.googledomains.com")).toBe(false);
	});

	it("keeps Google's names when branding is not configured", async () => {
		delete process.env.GOOGLE_CLOUD_DNS_NAMESERVER_DOMAIN;

		await expect(
			delegationNameservers(["ns-cloud-a1.googledomains.com"]),
		).resolves.toEqual(["ns-cloud-a1.googledomains.com"]);
	});

	it("keeps Google's names until every branded name resolves", async () => {
		lookups.resolve4.mockImplementation(async (host) => {
			if (host === `a2.${DOMAIN}`) {
				throw lookupError("ENOTFOUND");
			}
			return ["192.0.2.1"];
		});

		const google = [
			"ns-cloud-a1.googledomains.com",
			"ns-cloud-a2.googledomains.com",
		];
		await expect(delegationNameservers(google)).resolves.toEqual(google);
	});

	it("hands out branded names and points the zone apex at them", async () => {
		const apexNs: Rrset = {
			name: "example.com.",
			type: "NS",
			ttl: 21600,
			rrdatas: [
				"ns-cloud-b1.googledomains.com.",
				"ns-cloud-b2.googledomains.com.",
				"ns-cloud-b3.googledomains.com.",
				"ns-cloud-b4.googledomains.com.",
			],
		};
		const apexSoa: Rrset = {
			name: "example.com.",
			type: "SOA",
			ttl: 21600,
			rrdatas: [
				"ns-cloud-b1.googledomains.com. cloud-dns-hostmaster.google.com. 1 21600 3600 259200 300",
			],
		};
		mockFetch((call) => {
			if (call.url.endsWith("/rrsets")) {
				return respond(200, { rrsets: [apexNs, apexSoa] });
			}
			if (call.url.endsWith("/managedZones")) {
				return respond(200, {
					name: "ploy-dom1",
					dnsName: "example.com.",
					nameServers: apexNs.rrdatas,
				});
			}
			return respond(200, {});
		});

		const zone = await googleCloudDnsProvider.provisionZone({
			domain: "example.com",
			organizationId: "org1",
			domainId: "dom1",
		});

		expect(zone.nameservers).toEqual([`b1.${DOMAIN}`, `b2.${DOMAIN}`]);
		expect(changes().map((call) => call.body)).toEqual([
			{
				deletions: [apexNs, apexSoa],
				additions: [
					{ ...apexNs, rrdatas: [`b1.${DOMAIN}.`, `b2.${DOMAIN}.`] },
					{
						...apexSoa,
						rrdatas: [
							`b1.${DOMAIN}. cloud-dns-hostmaster.google.com. 1 21600 3600 259200 300`,
						],
					},
				],
			},
		]);
	});

	it("does nothing without a nameserver zone", async () => {
		mockFetch(() => respond(200, {}));

		await syncBrandedNameservers();

		expect(calls).toHaveLength(0);
	});

	it("refuses a zone that serves another domain", async () => {
		process.env.GOOGLE_CLOUD_DNS_NAMESERVER_ZONE = "ploy-nameservers";
		mockFetch(() => respond(200, { name: "x", dnsName: "victim.example." }));

		await expect(syncBrandedNameservers()).rejects.toThrow("not ns.ploy.test");
		expect(changes()).toHaveLength(0);
	});

	it("mirrors Google's addresses and keeps hosts whose lookup failed", async () => {
		process.env.GOOGLE_CLOUD_DNS_NAMESERVER_ZONE = "ploy-nameservers";
		process.env.GOOGLE_CLOUD_DNS_NAMESERVER_PROJECT = "polar-lights";
		lookups.resolve4.mockImplementation(async (host) => {
			if (host.startsWith("ns-cloud-b1.")) {
				throw lookupError("ESERVFAIL");
			}
			return [googleAddress(host)];
		});
		lookups.resolve6.mockImplementation(async (host) => {
			if (host.startsWith("ns-cloud-a1.")) {
				return ["2001:db8::a1"];
			}
			throw lookupError("ENODATA");
		});

		const staleA1: Rrset = {
			name: `a1.${DOMAIN}.`,
			type: "A",
			ttl: 3600,
			rrdatas: ["198.51.100.1"],
		};
		const keptB1: Rrset = {
			name: `b1.${DOMAIN}.`,
			type: "A",
			ttl: 3600,
			rrdatas: ["198.51.100.2"],
		};
		const stray: Rrset = {
			name: `old.${DOMAIN}.`,
			type: "A",
			ttl: 3600,
			rrdatas: ["198.51.100.3"],
		};
		const apexNs: Rrset = {
			name: `${DOMAIN}.`,
			type: "NS",
			ttl: 21600,
			rrdatas: ["ns-cloud-d1.googledomains.com."],
		};

		mockFetch((call) =>
			call.url.endsWith("/rrsets")
				? respond(200, { rrsets: [apexNs, staleA1, keptB1, stray] })
				: call.method === "GET"
					? respond(200, { name: "ploy-nameservers", dnsName: `${DOMAIN}.` })
					: respond(200, {}),
		);

		await syncBrandedNameservers();

		expect(lookups.servers).toHaveBeenCalledWith(["8.8.8.8", "1.1.1.1"]);
		expect(calls[0].url).toContain(
			"/projects/polar-lights/managedZones/ploy-nameservers",
		);

		const [change] = changes();
		expect(changes()).toHaveLength(1);
		expect(change.url).toContain("/projects/polar-lights/");

		const body = change.body as { additions: Rrset[]; deletions: Rrset[] };
		expect(body.deletions).toEqual([stray, staleA1]);
		expect(body.additions).toHaveLength(10);
		expect(body.additions).toContainEqual({
			...staleA1,
			rrdatas: ["203.0.113.11"],
		});
		expect(body.additions).toContainEqual({
			name: `a1.${DOMAIN}.`,
			type: "AAAA",
			ttl: 3600,
			rrdatas: ["2001:db8::a1"],
		});
		expect(body.additions).not.toContainEqual(
			expect.objectContaining({ name: `b1.${DOMAIN}.` }),
		);
	});
});
