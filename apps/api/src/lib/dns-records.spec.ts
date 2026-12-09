import { describe, expect, test } from "vitest";

import { DnsProvider } from "@meetploy/db";

import {
	classifyImportCandidates,
	createDnsRecordSchema,
	DUPLICATE_DMARC_ERROR,
	findRecordsMissingInPloy,
	getDnsRecordConflict,
	requiresExclusiveCname,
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
	const at = (type: string, name = "www") => ({ name, type });

	test("applies the CNAME/address coexistence rules", () => {
		expect(getDnsRecordConflict(at("cname"), [{ type: "a" }])).toMatch(/CNAME/);
		expect(getDnsRecordConflict(at("aaaa"), [{ type: "cname" }])).toMatch(
			/A\/AAAA/,
		);
		expect(getDnsRecordConflict(at("txt"), [{ type: "cname" }])).toBeNull();
		expect(getDnsRecordConflict(at("a"), [{ type: "a" }])).toBeNull();
		expect(getDnsRecordConflict(at("cname", "@"), [])).toBeNull();
	});

	test("makes a CNAME own its name on managed zones", () => {
		expect(getDnsRecordConflict(at("cname"), [{ type: "txt" }], true)).toMatch(
			/other records exist/,
		);
		expect(getDnsRecordConflict(at("mx"), [{ type: "cname" }], true)).toMatch(
			/CNAME record exists/,
		);
		expect(getDnsRecordConflict(at("cname"), [], true)).toBeNull();
	});

	test("requires flattening for an apex CNAME on managed zones", () => {
		expect(getDnsRecordConflict(at("cname", "@"), [], true)).toMatch(
			/flattening/,
		);
		expect(
			getDnsRecordConflict(
				{ name: "@", type: "cname", flattenCname: true },
				[{ type: "txt" }, { type: "mx" }],
				true,
			),
		).toBeNull();
		expect(
			getDnsRecordConflict(
				at("txt", "@"),
				[{ type: "cname", flattenCname: true }],
				true,
			),
		).toBeNull();
	});

	test("allows one customer DMARC record per name", () => {
		const dmarc = {
			name: "_dmarc",
			type: "txt",
			content: "v=DMARC1; p=reject",
		};
		expect(
			getDnsRecordConflict(dmarc, [
				{ type: "txt", content: "v=DMARC1; p=none;" },
			]),
		).toBe(DUPLICATE_DMARC_ERROR);
		expect(
			getDnsRecordConflict(dmarc, [
				{ type: "txt", content: "v=DMARC1; p=none;", emailDomainId: "ed_1" },
				{ type: "txt", content: "unrelated" },
			]),
		).toBeNull();
		expect(
			getDnsRecordConflict({ ...dmarc, content: "unrelated" }, [
				{ type: "txt", content: "v=DMARC1; p=none;" },
			]),
		).toBeNull();
	});
});

describe("requiresExclusiveCname", () => {
	test("only applies to managed zones", () => {
		expect(
			requiresExclusiveCname({ dnsProvider: DnsProvider.GOOGLE_CLOUD_DNS }),
		).toBe(true);
		expect(
			requiresExclusiveCname({ dnsProvider: DnsProvider.SELF_HOSTED }),
		).toBe(false);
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

	test("accepts record types in any case and stores them lower case", () => {
		for (const type of ["TXT", "txt", "Mx", "CNAME"]) {
			const parsed = createDnsRecordSchema.parse({
				name: "_dmarc",
				type,
				content: "v=DMARC1; p=none;",
			});
			expect(parsed.type).toBe(type.toLowerCase());
		}
		expect(
			createDnsRecordSchema.safeParse({ name: "@", type: "SOA", content: "x" })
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

	test("applies the managed-zone CNAME rules to imports", () => {
		const result = classifyImportCandidates(
			existing,
			[
				candidate("@", "cname", "apex.host.net"),
				candidate("app", "txt", "hello"),
				candidate("blog", "cname", "blogs.host.net"),
				candidate("blog", "txt", "hello"),
			],
			true,
		);

		expect(result.map((r) => r.status)).toEqual([
			"conflict",
			"conflict",
			"new",
			"conflict",
		]);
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

	test("ignores the old mail setup once Ploy serves the domain's mail", () => {
		const previous = [
			candidate("@", "mx", "eforward1.registrar-servers.com", 10),
			candidate("@", "mx", "eforward2.registrar-servers.com", 10),
			candidate("@", "mx", "eforward3.registrar-servers.com", 10),
			candidate("@", "mx", "eforward4.registrar-servers.com", 15),
			candidate("@", "mx", "eforward5.registrar-servers.com", 20),
			candidate(
				"@",
				"txt",
				"v=spf1 include:spf.efwd.registrar-servers.com ~all",
			),
		];
		const ploy = [
			{
				name: "@",
				type: "mx",
				content: "inbound-smtp.us-east-1.amazonaws.com",
				priority: 10,
			},
			{
				name: "bounce",
				type: "mx",
				content: "feedback-smtp.us-east-1.amazonses.com",
				priority: 10,
			},
			{
				name: "bounce",
				type: "txt",
				content: "v=spf1 include:amazonses.com ~all",
				priority: null,
			},
		];

		expect(findRecordsMissingInPloy(previous, ploy)).toEqual([]);
	});

	test("ignores an old SPF record when Ploy has its own", () => {
		const previous = [candidate("@", "txt", "v=spf1 include:old.host ~all")];
		const ploy = [
			{
				name: "@",
				type: "txt",
				content: "v=spf1 include:new.host ~all",
				priority: null,
			},
		];

		expect(findRecordsMissingInPloy(previous, ploy)).toEqual([]);
	});

	test("still reports mail records that were not moved to Ploy", () => {
		const previous = [
			candidate("@", "mx", "mx1.mailhost.net", 10),
			candidate("@", "txt", "v=spf1 include:mailhost.net ~all"),
			candidate("@", "txt", "google-site-verification=abc"),
		];
		const ploy = [
			{ name: "@", type: "a", content: "192.0.2.10", priority: null },
			{
				name: "@",
				type: "txt",
				content: "google-site-verification=other",
				priority: null,
			},
			{
				name: "bounce",
				type: "mx",
				content: "feedback-smtp.us-east-1.amazonses.com",
				priority: 10,
			},
		];

		expect(findRecordsMissingInPloy(previous, ploy)).toEqual(previous);
	});
});
