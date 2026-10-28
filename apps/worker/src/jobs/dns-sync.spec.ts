import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
	db,
	DnsManagementMode,
	DnsProvider,
	DnsSyncStatus,
	inArray,
	tables,
} from "@meetploy/db";

import {
	selectDomainsAwaitingDelegation,
	selectDomainsToSync,
} from "./dns-sync.js";

const ORG_ID = "dnsjob-spec-org";
const HOUR_MS = 3600_000;

type DomainInsert = typeof tables.organizationDomain.$inferInsert;

function domain(id: string, overrides: Partial<DomainInsert>): DomainInsert {
	return {
		id: `dnsjob-${id}`,
		organizationId: ORG_ID,
		domain: `${id}.dnsjob.example.test`,
		verificationToken: "token",
		dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
		dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS,
		dnsZoneRef: `ploy-dnsjob-${id}`,
		dnsSyncStatus: DnsSyncStatus.SYNCED,
		dnsSyncedAt: new Date(),
		...overrides,
	};
}

const DOMAINS: DomainInsert[] = [
	domain("current", {}),
	domain("drifted", { dnsSyncedAt: new Date(Date.now() - 2 * HOUR_MS) }),
	domain("never-synced", {
		dnsSyncedAt: null,
		dnsSyncStatus: DnsSyncStatus.PENDING,
	}),
	domain("behind", {
		dnsRevision: 2,
		dnsSyncedRevision: 1,
		dnsSyncedAt: new Date(Date.now() - 10 * 60_000),
	}),
	domain("failed-backoff", {
		dnsSyncStatus: DnsSyncStatus.FAILED,
		dnsSyncRetryAt: new Date(Date.now() + HOUR_MS),
	}),
	domain("failed-due", {
		dnsSyncStatus: DnsSyncStatus.FAILED,
		dnsSyncRetryAt: new Date(Date.now() - 1000),
	}),
	domain("self-hosted-drifted", {
		dnsProvider: DnsProvider.SELF_HOSTED,
		dnsSyncedAt: new Date(Date.now() - 2 * HOUR_MS),
	}),
	domain("self-hosted-pending", {
		dnsProvider: DnsProvider.SELF_HOSTED,
		dnsSyncStatus: DnsSyncStatus.PENDING,
		dnsSyncedAt: null,
	}),
	domain("legacy", { dnsZoneRef: null, dnsSyncStatus: DnsSyncStatus.PENDING }),
	domain("third-party", {
		dnsManagementMode: DnsManagementMode.THIRD_PARTY,
		dnsSyncStatus: DnsSyncStatus.PENDING,
	}),
	domain("undelegated-new", {
		nsVerified: false,
		assignedNameservers: ["ns-a.example.net."],
	}),
	domain("undelegated-checked", {
		nsVerified: false,
		assignedNameservers: ["ns-a.example.net."],
		nsCheckedAt: new Date(Date.now() - HOUR_MS),
	}),
	domain("undelegated-self-hosted", {
		dnsProvider: DnsProvider.SELF_HOSTED,
		nsVerified: false,
		assignedNameservers: ["ada.ns.ploy.test"],
	}),
	domain("undelegated-no-ns", { nsVerified: false, assignedNameservers: [] }),
	domain("delegated", {
		nsVerified: true,
		assignedNameservers: ["ns-a.example.net."],
	}),
];

const ids = DOMAINS.map((row) => row.id ?? "");

async function cleanup(): Promise<void> {
	await db
		.delete(tables.organizationDomain)
		.where(inArray(tables.organizationDomain.id, ids));
	await db
		.delete(tables.organization)
		.where(inArray(tables.organization.id, [ORG_ID]));
}

const ours = (selected: string[]) =>
	selected
		.filter((id) => id.startsWith("dnsjob-"))
		.map((id) => id.slice("dnsjob-".length));

describe("dns-sync job", () => {
	beforeEach(async () => {
		await cleanup();
		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "DNS job spec" });
		await db.insert(tables.organizationDomain).values(DOMAINS);
	});

	afterAll(cleanup);

	it("picks domains that need a sync, behind-on-revision first", async () => {
		const selected = ours(await selectDomainsToSync(1000));

		expect(selected[0]).toBe("behind");
		expect(new Set(selected)).toEqual(
			new Set([
				"behind",
				"never-synced",
				"self-hosted-pending",
				"drifted",
				"failed-due",
			]),
		);
		expect(selected.indexOf("never-synced")).toBeLessThan(
			selected.indexOf("drifted"),
		);
	});

	it("checks undelegated managed zones, least recently checked first", async () => {
		const selected = ours(
			(await selectDomainsAwaitingDelegation(1000)).map((row) => row.id),
		);

		expect(selected).toEqual(["undelegated-new", "undelegated-checked"]);
	});
});
