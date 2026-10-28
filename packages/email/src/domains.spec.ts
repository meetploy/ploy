import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	DnsManagementMode,
	DomainVerificationStatus,
	eq,
	tables,
} from "@meetploy/db";
import { queueDomainSync } from "@meetploy/dns";

import { addCustomDomain, removeEmailDomain } from "./domains.js";

vi.mock("@meetploy/dns", () => ({ queueDomainSync: vi.fn() }));

const suffix = randomBytes(4).toString("hex");
const organizationId = `emaildns-org-${suffix}`;
const zoneId = `emaildns-zone-${suffix}`;
const zoneDomain = `emaildns-${suffix}.example.test`;

describe("email records on Ploy DNS", () => {
	beforeAll(async () => {
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Email DNS spec" });
		await db.insert(tables.organizationDomain).values({
			id: zoneId,
			organizationId,
			domain: zoneDomain,
			verificationToken: "token",
			verificationStatus: DomainVerificationStatus.VERIFIED,
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			nsVerified: true,
		});
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	});

	test("queues a zone sync when records are written and removed", async () => {
		const { row, managedDns } = await addCustomDomain(
			organizationId,
			`mail.${zoneDomain}`,
		);

		expect(managedDns).toBe(true);
		expect(queueDomainSync).toHaveBeenCalledWith(zoneId);
		const written = await db.query.dnsRecord.findMany({
			where: { emailDomainId: { eq: row.id } },
		});
		expect(written.length).toBeGreaterThan(0);

		vi.mocked(queueDomainSync).mockClear();
		await removeEmailDomain(row);

		expect(queueDomainSync).toHaveBeenCalledTimes(1);
		expect(queueDomainSync).toHaveBeenCalledWith(zoneId);
		const remaining = await db.query.dnsRecord.findMany({
			where: { organizationDomainId: { eq: zoneId } },
		});
		expect(remaining.filter((record) => record.emailDomainId)).toEqual([]);
	});
});
