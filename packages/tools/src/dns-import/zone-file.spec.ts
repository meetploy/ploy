import { describe, expect, test } from "vitest";

import { parseTtl, parseZoneFile } from "./zone-file.js";

const ZONE = `
$ORIGIN example.com.
$TTL 1h
@	IN	SOA	ns1.old-dns.net. hostmaster.example.com. (
		2024010101 ; serial
		7200       ; refresh
		3600       ; retry
		1209600    ; expire
		300 )      ; minimum
@		IN	NS	ns1.old-dns.net.
@		IN	NS	ns2.old-dns.net.
@	300	IN	A	192.0.2.10
		IN	AAAA	2001:db8::10
@		IN	MX	10 mx1.mailhost.net.
@		IN	MX	20 mx2
@		IN	TXT	"v=spf1 include:_spf.mailhost.net ~all"
@		IN	CAA	0 issue "letsencrypt.org"
www		IN	CNAME	@
blog	600	CNAME	blogs.example-host.net.
_dmarc	IN	TXT	"v=DMARC1; p=none; rua=mailto:dmarc@example.com"
google._domainkey IN TXT ( "v=DKIM1; k=rsa; "
		"p=MIIBIjANBgkq" "hkiG9w0BAQ" )
_sip._tls	IN	SRV	100 1 443 sipdir.online.lync.com.
dev		IN	NS	ns1.dev-host.net.
quoted	IN	TXT	"say \\"hi\\"; not a comment"
$ORIGIN shop.example.com.
@		IN	A	198.51.100.7
api		IN	A	198.51.100.8
other.org.	IN	A	192.0.2.1
*		IN	A	192.0.2.2
@		IN	PTR	host.example.com.
`;

describe("parseZoneFile", () => {
	const { records, warnings } = parseZoneFile(ZONE, "example.com");

	test("skips apex SOA and NS but keeps delegations", () => {
		expect(records.some((r) => r.name === "@" && r.type === "ns")).toBe(false);
		expect(records).toContainEqual({
			name: "dev",
			type: "ns",
			content: "ns1.dev-host.net",
			ttl: 3600,
			priority: null,
		});
	});

	test("applies explicit, $TTL and inherited owners", () => {
		expect(records).toContainEqual({
			name: "@",
			type: "a",
			content: "192.0.2.10",
			ttl: 300,
			priority: null,
		});
		expect(records).toContainEqual({
			name: "@",
			type: "aaaa",
			content: "2001:db8::10",
			ttl: 3600,
			priority: null,
		});
	});

	test("parses MX priority and resolves relative targets", () => {
		expect(records.filter((r) => r.type === "mx")).toEqual([
			{
				name: "@",
				type: "mx",
				content: "mx1.mailhost.net",
				ttl: 3600,
				priority: 10,
			},
			{
				name: "@",
				type: "mx",
				content: "mx2.example.com",
				ttl: 3600,
				priority: 20,
			},
		]);
	});

	test("handles @ targets, absolute targets and TTL without class", () => {
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "www",
				type: "cname",
				content: "example.com",
			}),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "blog",
				type: "cname",
				content: "blogs.example-host.net",
				ttl: 600,
			}),
		);
	});

	test("joins multi-string TXT across parentheses and keeps escapes", () => {
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "google._domainkey",
				type: "txt",
				content: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQ",
			}),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "quoted",
				content: 'say "hi"; not a comment',
			}),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "@",
				type: "txt",
				content: "v=spf1 include:_spf.mailhost.net ~all",
			}),
		);
	});

	test("normalizes CAA and SRV", () => {
		expect(records).toContainEqual(
			expect.objectContaining({
				type: "caa",
				content: "0 issue letsencrypt.org",
			}),
		);
		expect(records).toContainEqual({
			name: "_sip._tls",
			type: "srv",
			content: "100 1 443 sipdir.online.lync.com",
			ttl: 3600,
			priority: 100,
		});
	});

	test("follows $ORIGIN changes", () => {
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "shop",
				type: "a",
				content: "198.51.100.7",
			}),
		);
		expect(records).toContainEqual(
			expect.objectContaining({
				name: "api.shop",
				type: "a",
				content: "198.51.100.8",
			}),
		);
	});

	test("warns about out-of-zone, wildcard and unsupported records", () => {
		expect(
			warnings.some((w) => w.includes("other.org is outside example.com")),
		).toBe(true);
		expect(warnings.some((w) => w.includes("wildcard"))).toBe(true);
		expect(
			warnings.some((w) => w.includes("PTR records are not supported")),
		).toBe(true);
		expect(records.some((r) => r.content === "192.0.2.1")).toBe(false);
	});

	test("clamps TTLs into Ploy's accepted range", () => {
		const { records: clamped } = parseZoneFile(
			"@ 5 IN A 192.0.2.1\nwww 2w IN A 192.0.2.2\n",
			"example.com",
		);
		expect(clamped.map((r) => r.ttl)).toEqual([60, 86400]);
	});

	test("uses the zone apex as origin and ttl default without directives", () => {
		const { records: plain } = parseZoneFile(
			"example.com. IN MX 0 .\nmail.example.com. 120 IN A 192.0.2.3\n",
			"Example.com",
		);
		expect(plain).toEqual([
			{ name: "@", type: "mx", content: ".", ttl: 3600, priority: 0 },
			{
				name: "mail",
				type: "a",
				content: "192.0.2.3",
				ttl: 120,
				priority: null,
			},
		]);
	});
});

describe("parseTtl", () => {
	test("parses plain seconds and BIND units", () => {
		expect(parseTtl("300")).toBe(300);
		expect(parseTtl("1h30m")).toBe(5400);
		expect(parseTtl("1D")).toBe(86400);
		expect(parseTtl("IN")).toBeNull();
		expect(parseTtl("1x")).toBeNull();
	});
});
