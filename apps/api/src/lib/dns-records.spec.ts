import { describe, expect, test } from "vitest";

import {
	classifyImportCandidates,
	createDnsRecordSchema,
	findRecordsMissingInPloy,
	getDnsRecordConflict,
} from "./dns-records.js";

import type { DnsRecordCandidate } from "@meetploy/tools/dns-import";

function candidate(
	name: string,
	type: DnsRecordCandidate["type"],
	content: string,
	priority: number | null = null,
): DnsRecordCandidate {
	return { name, type, content, ttl: 3600, priority };
}

describe("getDnsRecordConflict", () => {
	test("applies the CNAME/address coexistence rules", () => {
		expect(getDnsRecordConflict("cname", [{ type: "a" }])).toMatch(/CNAME/);
		expect(getDnsRecordConflict("aaaa", [{ type: "cname" }])).toMatch(
			/A\/AAAA/,
		);
		expect(getDnsRecordConflict("txt", [{ type: "cname" }])).toBeNull();
		expect(getDnsRecordConflict("a", [{ type: "a" }])).toBeNull();
	});
});

describe("createDnsRecordSchema", () => {
	test("accepts underscore labels used by DMARC, DKIM and SRV", () => {
		for (const name of ["_dmarc", "google._domainkey", "_sip._tls", "@"]) {
			expect(
				createDnsRecordSchema.safeParse({ name, type: "txt", content: "x" })
					.success,
				name,
			).toBe(true);
		}
		expect(
			createDnsRecordSchema.safeParse({ name: "*", type: "a", content: "x" })
				.success,
		).toBe(false);
	});
});

describe("classifyImportCandidates", () => {
	const existing = [
		{ name: "@", type: "mx", content: "mx1.mailhost.net", priority: 10 },
		{ name: "app", type: "cname", content: "ploy.example", priority: null },
	];

	test("marks duplicates, conflicts and invalid records", () => {
		const result = classifyImportCandidates(existing, [
			candidate("@", "mx", "MX1.mailhost.net.", 10),
			candidate("@", "mx", "mx2.mailhost.net", 20),
			candidate("app", "a", "192.0.2.1"),
			candidate("WWW", "a", "192.0.2.1"),
			candidate("www", "a", "192.0.2.1"),
			candidate("www", "cname", "example.com"),
			candidate("_dmarc", "txt", "v=DMARC1; p=none"),
			{ ...candidate("slow", "a", "192.0.2.9"), ttl: 5 },
		]);

		expect(result.map((r) => [r.name, r.type, r.status])).toEqual([
			["@", "mx", "exists"],
			["@", "mx", "new"],
			["app", "a", "conflict"],
			["www", "a", "new"],
			["www", "cname", "conflict"],
			["_dmarc", "txt", "new"],
			["slow", "a", "invalid"],
		]);
		expect(result[2].reason).toMatch(/CNAME record exists/);
	});

	test("treats MX records with different priorities as different", () => {
		const [result] = classifyImportCandidates(existing, [
			candidate("@", "mx", "mx1.mailhost.net", 5),
		]);
		expect(result.status).toBe("new");
	});
});

describe("findRecordsMissingInPloy", () => {
	test("reports records only the previous provider serves", () => {
		const previous = [
			candidate("@", "a", "192.0.2.10"),
			candidate("@", "mx", "mx1.mailhost.net", 10),
			candidate("@", "txt", "v=spf1 -all"),
			candidate("blog", "cname", "blogs.host.net"),
			candidate("shop", "a", "192.0.2.20"),
		];
		const ploy = [
			{ name: "@", type: "cname", content: "ploy.example", priority: null },
			{ name: "@", type: "txt", content: "v=spf1 -all", priority: null },
			{ name: "shop", type: "a", content: "192.0.2.20", priority: null },
		];

		expect(findRecordsMissingInPloy(previous, ploy)).toEqual([
			candidate("@", "mx", "mx1.mailhost.net", 10),
			candidate("blog", "cname", "blogs.host.net"),
		]);
	});
});
