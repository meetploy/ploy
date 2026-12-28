import { beforeEach, describe, expect, it, vi } from "vitest";

import { readPlannedServingPublication } from "./serving-planned-publication.js";

const fixture = vi.hoisted(() => {
	const rows: unknown[] = [];
	return { rows, findMany: vi.fn(async () => rows) };
});
vi.mock("@meetploy/db", () => ({
	db: { query: { organizationDomain: { findMany: fixture.findMany } } },
	DnsManagementMode: { PLOY_MANAGED: "ploy_managed" },
	DnsRecordType: { A: "a", AAAA: "aaaa", CNAME: "cname" },
}));

function zone(
	records: Array<Record<string, unknown>>,
	options: { verified?: boolean; organizationId?: string } = {},
) {
	fixture.rows.push({
		id: "synthetic-zone",
		domain: "example.test",
		dnsRevision: 2,
		dnsSyncedRevision: 1,
		nsVerified: options.verified ?? true,
		organizationId: options.organizationId ?? "synthetic-owner",
		dnsRecords: records,
	});
}
function record(type: string, content: string) {
	return {
		id: "synthetic-record",
		name: "canary.probe",
		type,
		content,
		ttl: 300,
		flattenCname: false,
		ployRouting: true,
		proxied: false,
	};
}
function registerPlannedPublicationTests() {
	beforeEach(() => {
		fixture.rows.length = 0;
		fixture.findMany.mockClear();
	});
	describe("server-owned planned publication", () => {
		it("unions desired AAAA instead of accepting a caller's IPv4-only minimum", async () => {
			zone([record("aaaa", "2001:db8::1")]);
			const planned = await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
			);
			expect(planned.families).toEqual(["ipv4", "ipv6"]);
			expect(planned.retentionMs).toBe(300000);
		});
		it("includes flatten/alias intent and makes unknown proxy paths explicit", async () => {
			zone([
				{
					...record("cname", "edge.example.test."),
					flattenCname: true,
					proxied: true,
				},
			]);
			const planned = await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
			);
			expect(planned.aliasTargets).toEqual(["edge.example.test"]);
			expect(planned.proxied).toBe(true);
		});
		it("binds record identity/revision so re-added or planned records reset proof", async () => {
			zone([record("a", "192.0.2.1")]);
			const before = await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
			);
			fixture.rows.length = 0;
			zone([{ ...record("a", "192.0.2.1"), id: "re-added-record" }]);
			const after = await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
			);
			expect(after.digest).not.toBe(before.digest);
		});
		it("does not invent authoritative absence for an owner's unverified planned zone", async () => {
			zone([record("aaaa", "2001:db8::1")], {
				verified: false,
				organizationId: "owned-org",
			});
			const planned = await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
				"owned-org",
			);
			expect(planned.known).toBe(false);
		});
		it("does not let a different unverified zone claimant define this binding's plan", async () => {
			zone([record("aaaa", "2001:db8::1")], {
				verified: false,
				organizationId: "other-org",
			});
			const planned = await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
				"owned-org",
			);
			expect(planned.known).toBe(true);
			expect(planned.families).toEqual(["ipv4"]);
		});
		it("projects only owned suffix address/alias intent, no TXT or credentials", async () => {
			await readPlannedServingPublication(
				"canary.probe.example.test",
				["ipv4"],
				1000,
			);
			expect(fixture.findMany).toHaveBeenCalledWith(
				expect.objectContaining({
					columns: {
						id: true,
						domain: true,
						dnsRevision: true,
						dnsSyncedRevision: true,
						nsVerified: true,
						organizationId: true,
					},
					with: {
						dnsRecords: expect.objectContaining({
							where: { type: { in: ["a", "aaaa", "cname"] } },
						}),
					},
				}),
			);
		});
	});
}
registerPlannedPublicationTests();
