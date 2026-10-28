import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	DnsManagementMode,
	DnsProvider,
	DnsSyncStatus,
	eq,
	inArray,
	sql,
	tables,
} from "@meetploy/db";

import { queueDomainSync, syncDomainToProvider } from "./sync.js";
import { DnsProviderError } from "./types.js";

import type { SyncRecordsInput } from "./types.js";

const syncRecords = vi.fn<(input: SyncRecordsInput) => Promise<void>>();

vi.mock("./registry.js", () => ({
	getDnsProvider: () => ({
		id: "google_cloud_dns",
		provisionZone: vi.fn(),
		deleteZone: vi.fn(),
		nameservers: vi.fn(),
		syncRecords,
	}),
}));

const ORG_ID = "dnssync-spec-org";
const DOMAIN_ID = "dnssync-spec-domain";

async function domainRow() {
	const row = await db.query.organizationDomain.findFirst({
		where: { id: { eq: DOMAIN_ID } },
	});
	if (!row) {
		throw new Error("domain row missing");
	}
	return row;
}

async function bumpRevision(): Promise<void> {
	await db
		.update(tables.organizationDomain)
		.set({ dnsRevision: sql`${tables.organizationDomain.dnsRevision} + 1` })
		.where(eq(tables.organizationDomain.id, DOMAIN_ID));
}

async function cleanup(): Promise<void> {
	await db
		.delete(tables.organizationDomain)
		.where(eq(tables.organizationDomain.id, DOMAIN_ID));
	await db
		.delete(tables.lock)
		.where(inArray(tables.lock.key, [`dns-sync:${DOMAIN_ID}`]));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

describe("syncDomainToProvider", () => {
	beforeEach(async () => {
		syncRecords.mockReset();
		syncRecords.mockResolvedValue(undefined);
		await cleanup();
		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "DNS sync spec" });
		await db.insert(tables.organizationDomain).values({
			id: DOMAIN_ID,
			organizationId: ORG_ID,
			domain: "dnssync-spec.example.test",
			verificationToken: "token",
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-dnssync-spec",
			dnsRevision: 3,
			dnsSyncStatus: DnsSyncStatus.PENDING,
		});
	});

	afterAll(cleanup);

	it("marks the domain synced at the revision it pushed", async () => {
		await syncDomainToProvider(DOMAIN_ID);

		const row = await domainRow();
		expect(row.dnsSyncStatus).toBe(DnsSyncStatus.SYNCED);
		expect(row.dnsSyncedRevision).toBe(3);
		expect(row.dnsSyncedAt).not.toBeNull();
		expect(syncRecords).toHaveBeenCalledTimes(1);
	});

	it("runs again when a newer revision lands mid-sync", async () => {
		syncRecords.mockImplementationOnce(async () => {
			await bumpRevision();
		});

		await syncDomainToProvider(DOMAIN_ID);

		const row = await domainRow();
		expect(syncRecords).toHaveBeenCalledTimes(2);
		expect(row.dnsSyncedRevision).toBe(4);
		expect(row.dnsSyncStatus).toBe(DnsSyncStatus.SYNCED);
	});

	it("never lowers a synced revision a newer sync already wrote", async () => {
		syncRecords.mockImplementationOnce(async () => {
			await db
				.update(tables.organizationDomain)
				.set({ dnsSyncedRevision: 9, dnsRevision: 9 })
				.where(eq(tables.organizationDomain.id, DOMAIN_ID));
		});

		await syncDomainToProvider(DOMAIN_ID);

		expect((await domainRow()).dnsSyncedRevision).toBe(9);
	});

	it("does not report SYNCED for a revision older than the latest", async () => {
		syncRecords.mockImplementation(async () => {
			await bumpRevision();
		});

		await syncDomainToProvider(DOMAIN_ID);

		const row = await domainRow();
		expect(row.dnsSyncStatus).toBe(DnsSyncStatus.PENDING);
		expect(row.dnsSyncedRevision).toBeLessThan(row.dnsRevision);
	});

	it("skips a domain another sync holds", async () => {
		let release: () => void = () => undefined;
		syncRecords.mockImplementationOnce(
			async () =>
				await new Promise<void>((resolve) => {
					release = resolve;
				}),
		);

		const first = syncDomainToProvider(DOMAIN_ID);
		await vi.waitFor(() => {
			expect(syncRecords).toHaveBeenCalledTimes(1);
		});
		await syncDomainToProvider(DOMAIN_ID);
		expect(syncRecords).toHaveBeenCalledTimes(1);

		release();
		await first;
		expect((await domainRow()).dnsSyncStatus).toBe(DnsSyncStatus.SYNCED);
	});

	it("records a failure with a growing backoff", async () => {
		syncRecords.mockRejectedValue(
			new DnsProviderError("The DNS zone was not found", 404),
		);

		const before = Date.now();
		await expect(syncDomainToProvider(DOMAIN_ID)).rejects.toThrow();
		const first = await domainRow();
		await expect(syncDomainToProvider(DOMAIN_ID)).rejects.toThrow();
		const second = await domainRow();

		expect(first.dnsSyncStatus).toBe(DnsSyncStatus.FAILED);
		expect(first.dnsSyncError).toBe("The DNS zone was not found");
		expect(first.dnsSyncAttempts).toBe(1);
		expect(second.dnsSyncAttempts).toBe(2);
		const firstDelay = (first.dnsSyncRetryAt?.getTime() ?? 0) - before;
		const secondDelay = (second.dnsSyncRetryAt?.getTime() ?? 0) - before;
		expect(firstDelay).toBeGreaterThan(20_000);
		expect(secondDelay).toBeGreaterThan(firstDelay);
	});

	it("keeps unexpected errors out of the stored message", async () => {
		syncRecords.mockRejectedValue(
			new Error("connect ECONNREFUSED /projects/x/managedZones/y"),
		);

		await expect(syncDomainToProvider(DOMAIN_ID)).rejects.toThrow();

		expect((await domainRow()).dnsSyncError).toBe(
			"DNS sync failed. Ploy will retry automatically.",
		);
	});

	it("resets the backoff after a successful sync", async () => {
		syncRecords.mockRejectedValueOnce(new DnsProviderError("nope", 400));
		await expect(syncDomainToProvider(DOMAIN_ID)).rejects.toThrow();

		await syncDomainToProvider(DOMAIN_ID);

		const row = await domainRow();
		expect(row.dnsSyncAttempts).toBe(0);
		expect(row.dnsSyncRetryAt).toBeNull();
		expect(row.dnsSyncError).toBeNull();
	});
});

describe("queueDomainSync", () => {
	beforeEach(async () => {
		syncRecords.mockReset();
		syncRecords.mockResolvedValue(undefined);
		await cleanup();
		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "DNS sync spec" });
		await db.insert(tables.organizationDomain).values({
			id: DOMAIN_ID,
			organizationId: ORG_ID,
			domain: "dnssync-spec.example.test",
			verificationToken: "token",
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
			dnsZoneRef: "ploy-dnssync-spec",
			dnsSyncStatus: DnsSyncStatus.FAILED,
			dnsSyncRetryAt: new Date(Date.now() + 3600_000),
		});
	});

	afterAll(cleanup);

	it("bumps the revision, lifts the backoff and syncs", async () => {
		queueDomainSync(DOMAIN_ID);

		await vi.waitFor(async () => {
			expect((await domainRow()).dnsSyncStatus).toBe(DnsSyncStatus.SYNCED);
		});
		const row = await domainRow();
		expect(row.dnsRevision).toBe(1);
		expect(row.dnsSyncedRevision).toBe(1);
		expect(row.dnsSyncRetryAt).toBeNull();
	});
});
