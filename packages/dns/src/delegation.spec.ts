import dns from "dns/promises";

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	db,
	DnsManagementMode,
	DnsProvider,
	DomainVerificationStatus,
	eq,
	tables,
} from "@meetploy/db";

import { verifyDelegation } from "./delegation.js";
import { queueDomainSync } from "./sync.js";

vi.mock("./sync.js", () => ({ queueDomainSync: vi.fn() }));

const ORG_ID = "dnsdeleg-spec-org";
const DOMAIN = { id: "dnsdeleg-spec-domain", domain: "dnsdeleg.example.test" };
const ZONE_NAMESERVERS = [
	"ns-cloud-a1.googledomains.com.",
	"ns-cloud-a2.googledomains.com.",
];

async function domainRow() {
	const row = await db.query.organizationDomain.findFirst({
		where: { id: { eq: DOMAIN.id } },
	});
	if (!row) {
		throw new Error("domain row missing");
	}
	return row;
}

async function cleanup(): Promise<void> {
	await db
		.delete(tables.organizationDomain)
		.where(eq(tables.organizationDomain.id, DOMAIN.id));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

describe("verifyDelegation", () => {
	beforeEach(async () => {
		await cleanup();
		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "DNS delegation spec" });
		await db.insert(tables.organizationDomain).values({
			...DOMAIN,
			organizationId: ORG_ID,
			verificationToken: "token",
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-dnsdeleg",
			assignedNameservers: ZONE_NAMESERVERS,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.mocked(queueDomainSync).mockClear();
	});

	afterAll(cleanup);

	it("verifies a domain delegated to its zone and syncs it", async () => {
		vi.spyOn(dns, "resolveNs").mockResolvedValue([
			"NS-CLOUD-A2.googledomains.com",
			"ns-cloud-a1.googledomains.com",
		]);

		const check = await verifyDelegation(DOMAIN, ZONE_NAMESERVERS);

		expect(check.status).toBe("verified");
		const row = await domainRow();
		expect(row.nsVerified).toBe(true);
		expect(row.verificationStatus).toBe(DomainVerificationStatus.VERIFIED);
		expect(row.nsCheckedAt).not.toBeNull();
		expect(queueDomainSync).toHaveBeenCalledWith(DOMAIN.id);
	});

	it("reports a domain still delegated elsewhere", async () => {
		vi.spyOn(dns, "resolveNs").mockResolvedValue([
			"ns-cloud-a1.googledomains.com",
			"ns1.registrar.example",
		]);

		const check = await verifyDelegation(DOMAIN, ZONE_NAMESERVERS);

		expect(check).toEqual({
			status: "mismatch",
			nameservers: ["ns-cloud-a1.googledomains.com", "ns1.registrar.example"],
		});
		const row = await domainRow();
		expect(row.nsVerified).toBe(false);
		expect(row.nsCheckedAt).not.toBeNull();
		expect(queueDomainSync).not.toHaveBeenCalled();
	});

	it("reports a failed lookup", async () => {
		vi.spyOn(dns, "resolveNs").mockRejectedValue(new Error("ESERVFAIL"));

		await expect(verifyDelegation(DOMAIN, ZONE_NAMESERVERS)).resolves.toEqual({
			status: "unresolved",
		});
		expect((await domainRow()).nsVerified).toBe(false);
	});

	it("never verifies against an empty nameserver list", async () => {
		vi.spyOn(dns, "resolveNs").mockResolvedValue(["ns1.registrar.example"]);

		const check = await verifyDelegation(DOMAIN, []);

		expect(check.status).toBe("mismatch");
	});
});
