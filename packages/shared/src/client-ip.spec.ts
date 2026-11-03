import { describe, expect, it } from "vitest";

import {
	canonicalIp,
	canonicalPeerIp,
	ipInCidrs,
	parseCidrList,
	resolveTrustedClientIp,
} from "./client-ip.js";

describe("canonicalPeerIp", () => {
	it.each([
		["127.0.0.1:64345", "127.0.0.1"],
		["203.0.113.9", "203.0.113.9"],
		["[2001:DB8:0:0:0:0:0:1]:443", "2001:db8::1"],
		["[::1]", "::1"],
		["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
		["::ffff:198.51.100.4", "198.51.100.4"],
		["[::ffff:c633:6404]:80", "198.51.100.4"],
		["0:0:0:0:0:0:0:0", "::"],
		["2001:db8:1:2:3:4:5:6", "2001:db8:1:2:3:4:5:6"],
	])("%s -> %s", (input, expected) => {
		expect(canonicalPeerIp(input)).toBe(expected);
	});

	it.each([
		"",
		"localhost",
		"fe80::1%eth0",
		"1.2.3.4, 5.6.7.8",
		"01.2.3.4",
		"256.1.1.1",
		"1.2.3",
		"::1::2",
		"1:2:3:4:5:6:7:8:9",
		42,
		undefined,
	])("rejects %j", (input) => {
		expect(canonicalPeerIp(input)).toBeNull();
	});
});

describe("canonicalIp", () => {
	it("accepts only a single bare address", () => {
		expect(canonicalIp("198.51.100.7")).toBe("198.51.100.7");
		expect(canonicalIp("198.51.100.7:80")).toBeNull();
		expect(canonicalIp("[::1]")).toBeNull();
		expect(canonicalIp("198.51.100.7,10.0.0.1")).toBeNull();
	});
});

describe("CIDRs", () => {
	const cidrs = parseCidrList("10.64.0.0/18, 2001:db8::/32");
	it.each([
		["10.64.0.1", true],
		["10.64.63.255", true],
		["10.64.64.0", false],
		["192.168.1.1", false],
		["2001:db8:ffff::1", true],
		["2001:db9::1", false],
		["::ffff:10.64.1.1", true],
	])("%s in range: %s", (ip, expected) => {
		expect(ipInCidrs(ip, cidrs)).toBe(expected);
	});

	it("parses empty lists and rejects malformed ranges", () => {
		expect(parseCidrList(undefined)).toEqual([]);
		expect(parseCidrList(" ")).toEqual([]);
		expect(() => parseCidrList("10.0.0.0/33")).toThrow();
		expect(() => parseCidrList("10.0.0.0/8/1")).toThrow();
		expect(() => parseCidrList("example.com/8")).toThrow();
	});
});

describe("resolveTrustedClientIp", () => {
	const proxies = parseCidrList("10.64.0.0/18");

	it("uses the socket peer when no proxy is trusted", () => {
		expect(resolveTrustedClientIp("203.0.113.5:5000", "1.1.1.1", [])).toBe(
			"203.0.113.5",
		);
	});

	it("ignores X-Real-IP from peers outside the trusted ranges", () => {
		expect(
			resolveTrustedClientIp("203.0.113.5:5000", "198.51.100.1", proxies),
		).toBe("203.0.113.5");
		expect(
			resolveTrustedClientIp("192.168.0.2:5000", "198.51.100.1", proxies),
		).toBe("192.168.0.2");
	});

	it("uses X-Real-IP from a trusted proxy", () => {
		expect(
			resolveTrustedClientIp("10.64.1.7:39000", "2001:DB8::0:1", proxies),
		).toBe("2001:db8::1");
	});

	it.each([
		null,
		"",
		"198.51.100.1, 203.0.113.9",
		"198.51.100.1:443",
		" 198.51.100.1",
		"unknown",
	])("drops a trusted proxy's malformed X-Real-IP %j", (header) => {
		expect(
			resolveTrustedClientIp("10.64.1.7:39000", header, proxies),
		).toBeNull();
	});

	it("drops malformed peers", () => {
		expect(
			resolveTrustedClientIp("garbage", "198.51.100.1", proxies),
		).toBeNull();
	});
});
