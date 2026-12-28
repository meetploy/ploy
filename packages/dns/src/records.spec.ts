import { describe, expect, it, vi } from "vitest";

import { DnsRecordType } from "@meetploy/db";

import { resolveFlattened } from "./flatten.js";
import {
	chunkChange,
	diffRrsets,
	dnsRecordContentError,
	isDmarcRecord,
	rrdata,
	splitTxt,
	toRrsets,
} from "./records.js";

import type { resolveFlattened as ResolveFlattened } from "./flatten.js";
import type { DesiredRecord, Rrset } from "./types.js";

vi.mock("./flatten.js", async (importOriginal) => {
	const actual = await importOriginal<{
		resolveFlattened: typeof ResolveFlattened;
	}>();

	return {
		...actual,
		resolveFlattened: vi.fn(async () => ({
			a: ["203.0.113.10"],
			aaaa: ["2001:db8::1"],
		})),
	};
});

function record(overrides: Partial<DesiredRecord>): DesiredRecord {
	return {
		name: "@",
		type: DnsRecordType.A,
		content: "203.0.113.1",
		ttl: 3600,
		priority: null,
		flattenCname: false,
		...overrides,
	};
}

describe("isDmarcRecord", () => {
	it("matches TXT records that publish a DMARC policy", () => {
		expect(isDmarcRecord({ type: "txt", content: "v=DMARC1; p=reject;" })).toBe(
			true,
		);
		expect(isDmarcRecord({ type: "TXT", content: ' "v=dmarc1;p=none"' })).toBe(
			true,
		);
		expect(isDmarcRecord({ type: "txt", content: "v=DMARC1" })).toBe(true);
		expect(isDmarcRecord({ type: "txt", content: "v=DMARC10; p=none" })).toBe(
			false,
		);
		expect(isDmarcRecord({ type: "txt", content: "v=spf1 -all" })).toBe(false);
		expect(isDmarcRecord({ type: "cname", content: "v=DMARC1; p=none" })).toBe(
			false,
		);
	});
});

describe("toRrsets", () => {
	it("qualifies apex and subdomain names", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({ name: "@" }),
			record({ name: "www", content: "203.0.113.2" }),
		]);

		expect(rrsets.map((r) => r.name)).toEqual([
			"example.com.",
			"www.example.com.",
		]);
	});

	it("groups records of the same name and type into one set", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({ name: "www", content: "203.0.113.2", ttl: 3600 }),
			record({ name: "www", content: "203.0.113.3", ttl: 300 }),
		]);

		expect(rrsets).toEqual([
			{
				name: "www.example.com.",
				type: "A",
				ttl: 300,
				rrdatas: ["203.0.113.2", "203.0.113.3"],
			},
		]);
	});

	it("encodes each record type for the provider", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({
				name: "www",
				type: DnsRecordType.CNAME,
				content: "handler.ploy.io",
			}),
			record({ name: "@", type: DnsRecordType.TXT, content: 'a "b" c' }),
			record({
				name: "@",
				type: DnsRecordType.MX,
				content: "mail.example.com",
				priority: 20,
			}),
			record({
				name: "_sip._tcp",
				type: DnsRecordType.SRV,
				content: "10 5 5060 sip.example.com",
			}),
			record({
				name: "@",
				type: DnsRecordType.CAA,
				content: "0 issue letsencrypt.org",
			}),
		]);

		expect(Object.fromEntries(rrsets.map((r) => [r.type, r.rrdatas]))).toEqual({
			CNAME: ["handler.ploy.io."],
			TXT: ['"a \\"b\\" c"'],
			MX: ["20 mail.example.com."],
			SRV: ["10 5 5060 sip.example.com."],
			CAA: ['0 issue "letsencrypt.org"'],
		});
	});

	it("splits TXT values into 255-byte strings", async () => {
		const dkim = `v=DKIM1; k=rsa; p=${"A".repeat(400)}`;
		const {
			rrsets: [rrset],
		} = await toRrsets("example.com", [
			record({ name: "s1._domainkey", type: DnsRecordType.TXT, content: dkim }),
		]);

		const strings = [...rrset.rrdatas[0].matchAll(/"([^"]*)"/g)].map(
			(match) => match[1],
		);
		expect(strings.map((s) => s.length)).toEqual([255, dkim.length - 255]);
		expect(strings.join("")).toBe(dkim);
	});

	it("never splits a multi-byte character across TXT strings", () => {
		const chunks = splitTxt(`${"a".repeat(254)}é`);

		expect(chunks).toEqual(["a".repeat(254), "é"]);
	});

	it("keeps an already quoted CAA value and leaves a bare SRV target absolute", () => {
		expect(
			rrdata(
				record({
					type: DnsRecordType.CAA,
					content: '0 iodef "mailto:security@example.com"',
				}),
			),
		).toBe('0 iodef "mailto:security@example.com"');
		expect(
			rrdata(record({ type: DnsRecordType.SRV, content: "0 0 0 ." })),
		).toBe("0 0 0 .");
	});

	it("drops CNAME sets a managed zone would reject", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({
				name: "@",
				type: DnsRecordType.CNAME,
				content: "a.example.net",
			}),
			record({
				name: "mail",
				type: DnsRecordType.CNAME,
				content: "b.example.net",
			}),
			record({ name: "mail", type: DnsRecordType.TXT, content: "v=spf1 -all" }),
			record({
				name: "www",
				type: DnsRecordType.CNAME,
				content: "c.example.net",
			}),
		]);

		expect(rrsets.map((r) => `${r.name} ${r.type}`)).toEqual([
			"mail.example.com. TXT",
			"www.example.com. CNAME",
		]);
	});

	it("reports an unresolved flattened CNAME instead of dropping its addresses", async () => {
		vi.mocked(resolveFlattened).mockRejectedValueOnce(
			new Error("queryA ESERVFAIL handler.ploy.io"),
		);

		const zone = await toRrsets("example.com", [
			record({
				type: DnsRecordType.CNAME,
				content: "handler.ploy.io",
				flattenCname: true,
			}),
			record({ name: "www", content: "203.0.113.2" }),
		]);

		expect(zone.unresolved).toEqual([
			{ name: "example.com.", target: "handler.ploy.io" },
		]);
		expect(zone.rrsets.map((r) => r.name)).toEqual(["www.example.com."]);
	});

	it("skips rows whose content the zone would reject", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({ name: "bad", content: "not-an-ip" }),
			record({ name: "bad6", type: DnsRecordType.AAAA, content: "1.2.3.4" }),
			record({
				name: "alias",
				type: DnsRecordType.CNAME,
				content: "has space.example.net",
			}),
			record({ name: "good", content: " 203.0.113.5 " }),
		]);

		expect(rrsets).toEqual([
			{
				name: "good.example.com.",
				type: "A",
				ttl: 3600,
				rrdatas: ["203.0.113.5"],
			},
		]);
	});

	it("skips apex NS and SOA, which the provider owns", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({ name: "@", type: DnsRecordType.NS, content: "ada.ns.ploy.io" }),
			record({
				name: "sub",
				type: DnsRecordType.NS,
				content: "ada.ns.ploy.io",
			}),
		]);

		expect(rrsets).toEqual([
			{
				name: "sub.example.com.",
				type: "NS",
				ttl: 3600,
				rrdatas: ["ada.ns.ploy.io."],
			},
		]);
	});

	it("materialises an apex flattened CNAME as A and AAAA", async () => {
		const { rrsets } = await toRrsets("example.com", [
			record({
				name: "@",
				type: DnsRecordType.CNAME,
				content: "handler.ploy.io",
				flattenCname: true,
			}),
		]);

		expect(rrsets).toEqual([
			{
				name: "example.com.",
				type: "A",
				ttl: 300,
				rrdatas: ["203.0.113.10"],
			},
			{
				name: "example.com.",
				type: "AAAA",
				ttl: 300,
				rrdatas: ["2001:db8::1"],
			},
		]);
	});
});

describe("diffRrsets", () => {
	const a: Rrset = {
		name: "www.example.com.",
		type: "A",
		ttl: 300,
		rrdatas: ["203.0.113.1"],
	};

	it("adds a missing set", () => {
		expect(diffRrsets([], [a], "example.com")).toEqual({
			additions: [a],
			deletions: [],
		});
	});

	it("deletes a set that is no longer desired", () => {
		expect(diffRrsets([a], [], "example.com")).toEqual({
			additions: [],
			deletions: [a],
		});
	});

	it("replaces a changed set in both directions", () => {
		const changed = { ...a, rrdatas: ["203.0.113.2"] };

		expect(diffRrsets([a], [changed], "example.com")).toEqual({
			additions: [changed],
			deletions: [a],
		});
	});

	it("emits nothing when state already matches", () => {
		expect(
			diffRrsets([a], [{ ...a, rrdatas: [...a.rrdatas] }], "example.com"),
		).toEqual({ additions: [], deletions: [] });
	});

	it("never deletes provider-owned apex sets", () => {
		const ns: Rrset = {
			name: "example.com.",
			type: "NS",
			ttl: 86400,
			rrdatas: ["ns-cloud-a1.example.net."],
		};
		const soa: Rrset = {
			name: "example.com.",
			type: "SOA",
			ttl: 21600,
			rrdatas: ["ns-cloud-a1.example.net. admin. 1 21600 3600 259200 300"],
		};

		expect(diffRrsets([ns, soa], [], "example.com")).toEqual({
			additions: [],
			deletions: [],
		});
	});

	it("treats a delegated subdomain NS set as ours", async () => {
		const { rrsets: desired } = await toRrsets("example.com", [
			record({
				name: "sub",
				type: DnsRecordType.NS,
				content: "ns1.other.net",
			}),
		]);

		expect(diffRrsets(desired, desired, "example.com")).toEqual({
			additions: [],
			deletions: [],
		});
		expect(diffRrsets(desired, [], "example.com").deletions).toEqual(desired);
	});
});

describe("chunkChange", () => {
	const rrset = (name: string, value = "203.0.113.1"): Rrset => ({
		name: `${name}.example.com.`,
		type: "A",
		ttl: 300,
		rrdatas: [value],
	});

	it("leaves a change within the limits whole", () => {
		const change = { additions: [rrset("a")], deletions: [rrset("b")] };

		expect(chunkChange(change)).toEqual([change]);
	});

	it("splits large changes and keeps each replacement together", () => {
		const replaced = rrset("swap", "203.0.113.9");
		const change = {
			additions: [
				...Array.from({ length: 4 }, (_, i) => rrset(`new${i}`)),
				replaced,
			],
			deletions: [
				...Array.from({ length: 3 }, (_, i) => rrset(`old${i}`)),
				rrset("swap"),
			],
		};

		const chunks = chunkChange(change, 2, 2);

		for (const chunk of chunks) {
			expect(chunk.additions.length).toBeLessThanOrEqual(2);
			expect(chunk.deletions.length).toBeLessThanOrEqual(2);
		}
		const swapChunk = chunks.find((chunk) =>
			chunk.additions.includes(replaced),
		);
		expect(swapChunk?.deletions).toContainEqual(rrset("swap"));
		expect(chunks.flatMap((chunk) => chunk.additions)).toHaveLength(5);
		expect(chunks.flatMap((chunk) => chunk.deletions)).toHaveLength(4);
		expect(chunks[0].additions).toEqual([]);
	});

	it("emits nothing for an empty change", () => {
		expect(chunkChange({ additions: [], deletions: [] })).toEqual([]);
	});

	it("splits a change that exceeds the record data limit", () => {
		const txt = (name: string): Rrset => ({
			name: `${name}.example.com.`,
			type: "TXT",
			ttl: 300,
			rrdatas: [`"${"x".repeat(98)}"`],
		});
		const additions = Array.from({ length: 5 }, (_, i) => txt(`t${i}`));

		const chunks = chunkChange({ additions, deletions: [] }, 100, 100, 250);

		expect(chunks.map((chunk) => chunk.additions.length)).toEqual([2, 2, 1]);
	});

	it("still sends a single set larger than the limit on its own", () => {
		const big: Rrset = {
			name: "big.example.com.",
			type: "TXT",
			ttl: 300,
			rrdatas: [`"${"x".repeat(500)}"`],
		};

		expect(
			chunkChange(
				{ additions: [big, rrset("a")], deletions: [] },
				100,
				100,
				100,
			),
		).toEqual([
			{ additions: [big], deletions: [] },
			{ additions: [rrset("a")], deletions: [] },
		]);
	});
});

describe("diffRrsets with preserved names", () => {
	const apexA: Rrset = {
		name: "example.com.",
		type: "A",
		ttl: 300,
		rrdatas: ["203.0.113.10"],
	};
	const apexTxt: Rrset = {
		name: "example.com.",
		type: "TXT",
		ttl: 300,
		rrdatas: ['"v=spf1 -all"'],
	};

	it("keeps the served addresses of a preserved name", () => {
		expect(
			diffRrsets([apexA, apexTxt], [], "example.com", ["example.com."]),
		).toEqual({ additions: [], deletions: [apexTxt] });
	});
});

describe("dnsRecordContentError", () => {
	it.each([
		["a", "203.0.113.1"],
		["aaaa", "2001:db8::1"],
		["cname", "target.example.net."],
		["cname", "_dmarc.example.net"],
		["ns", "ns1.example.net"],
		["mx", "mail.example.com"],
		["srv", "10 5 5060 sip.example.com"],
		["srv", "0 0 0 ."],
		["caa", '0 issue "letsencrypt.org"'],
		["txt", "anything goes"],
	])("accepts %s %s", (type, content) => {
		expect(dnsRecordContentError({ type, content })).toBeNull();
	});

	it.each([
		["a", "203.0.113"],
		["a", "2001:db8::1"],
		["aaaa", "203.0.113.1"],
		["cname", "has space.example.net"],
		["cname", "-bad.example.net"],
		["mx", "mail..example.com"],
		["srv", "10 5 sip.example.com"],
		["srv", "10 5 70000 sip.example.com"],
		["caa", "0 issue"],
		["caa", "256 issue letsencrypt.org"],
	])("rejects %s %s", (type, content) => {
		expect(dnsRecordContentError({ type, content })).not.toBeNull();
	});
});
