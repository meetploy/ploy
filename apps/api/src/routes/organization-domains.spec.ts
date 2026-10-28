import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { lookupExternalNameservers } from "@/lib/dns-records.js";

import { redisClient } from "@meetploy/cache";
import {
	db,
	DnsManagementMode,
	DnsProvider,
	DnsSyncStatus,
	eq,
	OrganizationPlan,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { syncDomainToProvider } from "@meetploy/dns";

import { organizationDomains } from "./organization-domains.js";

import type * as DnsRecordsLib from "@/lib/dns-records.js";
import type { ServerTypes } from "@/vars.js";
import type { DnsProvider as DnsProviderPlane } from "@meetploy/dns";

const providers = vi.hoisted(() => {
	const fake = (id: string) => ({
		id,
		provisionZone: vi.fn(),
		deleteZone: vi.fn(),
		nameservers: vi.fn(),
		syncRecords: vi.fn(),
	});
	return {
		self_hosted: fake("self_hosted"),
		google_cloud_dns: fake("google_cloud_dns"),
	};
});

vi.mock("@meetploy/dns", () => ({
	getDnsProvider: (id?: DnsProvider | null) =>
		providers[
			id ?? DnsProvider.GOOGLE_CLOUD_DNS
		] as unknown as DnsProviderPlane,
	queueDomainSync: vi.fn(),
	syncDomainToProvider: vi.fn(),
	verifyDelegation: vi.fn(),
}));

vi.mock("@/lib/dns-records.js", async (importOriginal) => ({
	...(await importOriginal<typeof DnsRecordsLib>()),
	lookupExternalNameservers: vi.fn(async () => []),
}));

const USER_ID = "orgdomains-spec-user";
const ORG_ID = "orgdomains-spec-org";
const DOMAIN_ID = "orgdomains-spec-domain";
const DOMAIN = "orgdomains-spec.example.test";

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const record = await db.query.user.findFirst({ where: { id: USER_ID } });
	c.set("user", record ? { ...record, name: record.name ?? "" } : null);
	await next();
});
app.route("/orgs", organizationDomains);

async function cleanup() {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
	await db.delete(tables.user).where(eq(tables.user.id, USER_ID));
}

async function insertDomain(
	overrides: Partial<typeof tables.organizationDomain.$inferInsert>,
) {
	await db.insert(tables.organizationDomain).values({
		id: DOMAIN_ID,
		organizationId: ORG_ID,
		domain: DOMAIN,
		verificationToken: "token",
		dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
		...overrides,
	});
}

async function domainRow() {
	return await db.query.organizationDomain.findFirst({
		where: { id: { eq: DOMAIN_ID } },
	});
}

describe("organization domain DNS zones", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await cleanup();
		await db.insert(tables.user).values({
			id: USER_ID,
			name: "Domain owner",
			email: "orgdomains-spec@example.com",
			emailVerified: true,
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Org domains spec",
			plan: OrganizationPlan.PRO,
		});
		await db.insert(tables.userOrganization).values({
			userId: USER_ID,
			organizationId: ORG_ID,
			role: OrganizationRole.OWNER,
		});
	});

	afterAll(cleanup);

	it("keeps a pre-existing domain on its own provider", async () => {
		await insertDomain({ dnsProvider: DnsProvider.SELF_HOSTED });
		providers.self_hosted.provisionZone.mockResolvedValue({
			zoneRef: DOMAIN_ID,
			nameservers: ["ada.ns.ploy.test", "bob.ns.ploy.test"],
		});

		const response = await app.request(
			`/orgs/${ORG_ID}/domains/${DOMAIN_ID}/nameservers`,
		);

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			nameservers: ["ada.ns.ploy.test", "bob.ns.ploy.test"],
		});
		expect(providers.google_cloud_dns.provisionZone).not.toHaveBeenCalled();
		expect((await domainRow())?.dnsProvider).toBe(DnsProvider.SELF_HOSTED);
	});

	it("rolls a new domain back when its zone cannot be created", async () => {
		providers.google_cloud_dns.provisionZone.mockRejectedValue(
			new Error("unavailable"),
		);

		const response = await app.request(`/orgs/${ORG_ID}/domains`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				domain: DOMAIN,
				dnsManagementMode: "ploy_managed",
			}),
		});

		expect(response.status).toBe(502);
		expect(await domainRow()).toBeUndefined();
	});

	it("keeps the domain when its zone cannot be deleted", async () => {
		await insertDomain({
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-orgdomains-spec",
		});
		providers.google_cloud_dns.deleteZone.mockRejectedValue(
			new Error("containerNotEmpty"),
		);

		const response = await app.request(`/orgs/${ORG_ID}/domains/${DOMAIN_ID}`, {
			method: "DELETE",
		});

		expect(response.status).toBe(502);
		expect(await domainRow()).toBeDefined();
	});

	it("deletes the zone with the domain", async () => {
		await insertDomain({
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-orgdomains-spec",
		});
		providers.google_cloud_dns.deleteZone.mockResolvedValue(undefined);

		const response = await app.request(`/orgs/${ORG_ID}/domains/${DOMAIN_ID}`, {
			method: "DELETE",
		});

		expect(response.status).toBe(200);
		expect(providers.google_cloud_dns.deleteZone).toHaveBeenCalledWith(
			"ploy-orgdomains-spec",
			DOMAIN,
		);
		expect(await domainRow()).toBeUndefined();
	});

	it("keeps Ploy DNS when switching away fails to delete the zone", async () => {
		await insertDomain({
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-orgdomains-spec",
			dnsSyncStatus: DnsSyncStatus.SYNCED,
		});
		providers.google_cloud_dns.deleteZone.mockRejectedValue(
			new Error("unavailable"),
		);

		const response = await app.request(`/orgs/${ORG_ID}/domains/${DOMAIN_ID}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ dnsManagementMode: "third_party" }),
		});

		expect(response.status).toBe(502);
		const row = await domainRow();
		expect(row?.dnsManagementMode).toBe(DnsManagementMode.PLOY_MANAGED);
		expect(row?.dnsZoneRef).toBe("ploy-orgdomains-spec");
	});

	it("leaves the domain untouched when switching to Ploy DNS cannot create the zone", async () => {
		await insertDomain({
			dnsManagementMode: DnsManagementMode.THIRD_PARTY,
			nsVerified: true,
		});
		providers.google_cloud_dns.provisionZone.mockRejectedValue(
			new Error("unavailable"),
		);

		const response = await app.request(`/orgs/${ORG_ID}/domains/${DOMAIN_ID}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ dnsManagementMode: "ploy_managed" }),
		});

		expect(response.status).toBe(502);
		const row = await domainRow();
		expect(row?.dnsManagementMode).toBe(DnsManagementMode.THIRD_PARTY);
		expect(row?.nsVerified).toBe(true);
		expect(row?.dnsZoneRef).toBeNull();
	});

	it("switches to Ploy DNS with the zone in the same write", async () => {
		await insertDomain({ dnsManagementMode: DnsManagementMode.THIRD_PARTY });
		providers.google_cloud_dns.provisionZone.mockResolvedValue({
			zoneRef: "ploy-zone",
			nameservers: ["ns-cloud-a1.googledomains.com"],
		});

		const response = await app.request(`/orgs/${ORG_ID}/domains/${DOMAIN_ID}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ dnsManagementMode: "ploy_managed" }),
		});

		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			domain: { dnsZoneRef?: string; assignedNameservers: string[] };
		};
		expect(body.domain.assignedNameservers).toEqual([
			"ns-cloud-a1.googledomains.com",
		]);
		const row = await domainRow();
		expect(row?.dnsManagementMode).toBe(DnsManagementMode.PLOY_MANAGED);
		expect(row?.dnsProvider).toBe(DnsProvider.GOOGLE_CLOUD_DNS);
		expect(row?.dnsZoneRef).toBe("ploy-zone");
		expect(row?.dnsSyncStatus).toBe(DnsSyncStatus.PENDING);
	});

	it("excludes the zone's own nameservers from the previous ones on create", async () => {
		providers.google_cloud_dns.provisionZone.mockResolvedValue({
			zoneRef: "ploy-zone",
			nameservers: ["ns-cloud-a1.googledomains.com"],
		});

		const response = await app.request(`/orgs/${ORG_ID}/domains`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				domain: DOMAIN,
				dnsManagementMode: "ploy_managed",
			}),
		});

		expect(response.status).toBe(201);
		expect(lookupExternalNameservers).toHaveBeenCalledWith(DOMAIN, [
			"ns-cloud-a1.googledomains.com",
		]);
		const body = (await response.json()) as {
			domain: { dnsProvider: string };
			nameservers: string[];
		};
		expect(body.nameservers).toEqual(["ns-cloud-a1.googledomains.com"]);
		expect(body.domain.dnsProvider).toBe(DnsProvider.GOOGLE_CLOUD_DNS);
	});

	it("rate limits manual syncs per domain", async () => {
		await insertDomain({
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-orgdomains-spec",
		});
		await redisClient.del(`dns-sync:manual:${DOMAIN_ID}`);

		const sync = () =>
			app.request(`/orgs/${ORG_ID}/domains/${DOMAIN_ID}/sync`, {
				method: "POST",
			});

		expect((await sync()).status).toBe(200);
		expect((await sync()).status).toBe(429);
		expect(syncDomainToProvider).toHaveBeenCalledTimes(1);

		await redisClient.del(`dns-sync:manual:${DOMAIN_ID}`);
	});
});
