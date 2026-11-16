import { beforeEach, describe, expect, it, vi } from "vitest";

import { DNS_RCODE, DNS_TYPE } from "@/dns/types.js";

import { resolveDnsQuery } from "./index.js";

import type { OrganizationDomainRecord } from "./lookup.js";
import type { DnsPacket } from "dns2";

const lookupOrganizationDomain =
	vi.fn<(domain: string) => Promise<OrganizationDomainRecord | null>>();
const lookupAllDnsRecords = vi.fn(async () => [
	{
		id: "rec1",
		name: "@",
		type: "a",
		content: "203.0.113.1",
		ttl: 300,
		priority: null,
		flattenCname: false,
		ployRouting: false,
		projectId: null,
		branch: null,
		proxied: false,
	},
]);

vi.mock("./lookup.js", () => ({
	lookupAllDnsRecords: (...args: unknown[]) =>
		lookupAllDnsRecords(...(args as [])),
	lookupOrganizationDomain: (domain: string) =>
		lookupOrganizationDomain(domain),
}));

function domainRecord(
	overrides: Partial<OrganizationDomainRecord> = {},
): OrganizationDomainRecord {
	return {
		id: "dom1",
		domain: "example.com",
		organizationId: "org1",
		dnsManagementMode: "ploy_managed",
		dnsProvider: "self_hosted",
		nsVerified: true,
		assignedNameservers: ["ada.ns.ploy.io", "bob.ns.ploy.io"],
		...overrides,
	};
}

async function query(name: string): Promise<DnsPacket> {
	const request = {
		header: { id: 1, rcode: 0 },
		questions: [{ name, type: DNS_TYPE.A, class: 1 }],
		answers: [],
	} as unknown as DnsPacket;

	return await resolveDnsQuery(
		request,
		(req) =>
			({
				header: { ...req.header },
				questions: req.questions,
				answers: [],
			}) as unknown as DnsPacket,
	);
}

describe("resolveDnsQuery", () => {
	beforeEach(() => {
		lookupOrganizationDomain.mockReset();
		process.env.CUSTOM_DOMAIN = "ploy.io";
	});

	it("answers for a self-hosted Ploy-managed domain", async () => {
		lookupOrganizationDomain.mockResolvedValue(domainRecord());

		const response = await query("example.com");

		expect(response.answers).toHaveLength(1);
	});

	it("refuses a domain whose zone lives with another provider", async () => {
		lookupOrganizationDomain.mockResolvedValue(
			domainRecord({ dnsProvider: "google_cloud_dns" }),
		);

		const response = await query("example.com");

		expect(response.header.rcode).toBe(DNS_RCODE.REFUSED);
		expect(response.answers ?? []).toHaveLength(0);
	});

	it("refuses a domain that is not Ploy-managed", async () => {
		lookupOrganizationDomain.mockResolvedValue(
			domainRecord({ dnsManagementMode: "third_party" }),
		);

		const response = await query("example.com");

		expect(response.header.rcode).toBe(DNS_RCODE.REFUSED);
	});

	it("never answers from another organization's zone nested in a verified one", async () => {
		lookupOrganizationDomain.mockImplementation(async (domain) => {
			if (domain === "example.com") {
				return domainRecord();
			}
			if (domain === "www.example.com") {
				return domainRecord({
					id: "attacker",
					domain: "www.example.com",
					organizationId: "org2",
					nsVerified: false,
				});
			}
			return null;
		});
		lookupAllDnsRecords.mockClear();

		await query("www.example.com");

		expect(lookupAllDnsRecords).toHaveBeenCalledWith("dom1", "www");
		expect(lookupAllDnsRecords).not.toHaveBeenCalledWith(
			"attacker",
			expect.anything(),
		);
	});

	it("serves a nested zone held by the same organization", async () => {
		lookupOrganizationDomain.mockImplementation(async (domain) => {
			if (domain === "example.com") {
				return domainRecord();
			}
			if (domain === "app.example.com") {
				return domainRecord({ id: "dom2", domain: "app.example.com" });
			}
			return null;
		});
		lookupAllDnsRecords.mockClear();

		await query("app.example.com");

		expect(lookupAllDnsRecords).toHaveBeenCalledWith("dom2", "@");
	});
});
