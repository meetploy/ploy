import { describe, expect, it, vi } from "vitest";

import { DnsRecordType } from "@meetploy/db";

import { diffRrsets, toRrsets } from "./records.js";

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

describe("toRrsets", () => {
	it("qualifies apex and subdomain names", async () => {
		const rrsets = await toRrsets("example.com", [
			record({ name: "@" }),
			record({ name: "www", content: "203.0.113.2" }),
		]);

		expect(rrsets.map((r) => r.name)).toEqual([
			"example.com.",
			"www.example.com.",
		]);
	});

	it("groups records of the same name and type into one set", async () => {
		const rrsets = await toRrsets("example.com", [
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
		const rrsets = await toRrsets("example.com", [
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
				content: "10 5 5060 sip.example.com.",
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
			CAA: ["0 issue letsencrypt.org"],
		});
	});

	it("skips apex NS and SOA, which the provider owns", async () => {
		const rrsets = await toRrsets("example.com", [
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
		const rrsets = await toRrsets("example.com", [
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
		expect(diffRrsets([], [a])).toEqual({ additions: [a], deletions: [] });
	});

	it("deletes a set that is no longer desired", () => {
		expect(diffRrsets([a], [])).toEqual({ additions: [], deletions: [a] });
	});

	it("replaces a changed set in both directions", () => {
		const changed = { ...a, rrdatas: ["203.0.113.2"] };

		expect(diffRrsets([a], [changed])).toEqual({
			additions: [changed],
			deletions: [a],
		});
	});

	it("emits nothing when state already matches", () => {
		expect(diffRrsets([a], [{ ...a, rrdatas: [...a.rrdatas] }])).toEqual({
			additions: [],
			deletions: [],
		});
	});

	it("never deletes provider-owned apex sets", () => {
		const ns: Rrset = {
			name: "example.com.",
			type: "NS",
			ttl: 86400,
			rrdatas: ["ns-cloud-a1.example.net."],
		};

		expect(diffRrsets([ns], [])).toEqual({ additions: [], deletions: [] });
	});
});
