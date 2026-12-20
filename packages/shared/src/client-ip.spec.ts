import { describe, expect, it } from "vitest";

import {
	canonicalIp,
	canonicalPeerIp,
	clientIpRateLimitKey,
	getClientIp,
	ipInCidrs,
	normalizeClientIp,
	parseCidrList,
	resolveTrustedClientIp,
} from "./client-ip.js";

const headers = (values: Record<string, string>) => new Headers(values);

describe("normalizeClientIp", () => {
	it("accepts single IPv4 and IPv6 addresses in canonical form", () => {
		expect(normalizeClientIp(" 203.0.113.7 ")).toBe("203.0.113.7");
		expect(normalizeClientIp("2001:DB8::1")).toBe("2001:db8::1");
		expect(normalizeClientIp("::ffff:192.0.2.1")).toBe("192.0.2.1");
		expect(normalizeClientIp("::1")).toBe("::1");
		expect(normalizeClientIp("2001:db8:0:0:0:0:0:1")).toBe("2001:db8::1");
	});

	it("rejects lists, ports, zones and garbage", () => {
		for (const value of [
			"203.0.113.7, 35.191.0.1",
			"203.0.113.7:443",
			"256.1.1.1",
			"unknown",
			":",
			"::::",
			"1:2:3:4:5:6:7:8:9",
			"12345::1",
			"1::2::3",
			"fe80::1%eth0",
			"",
			undefined,
		]) {
			expect(normalizeClientIp(value)).toBeNull();
		}
	});
});

describe("getClientIp", () => {
	const env = { PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP" };

	it("trusts only the configured header", () => {
		expect(
			getClientIp(
				headers({
					"X-Ploy-Client-IP": "203.0.113.7",
					"X-Forwarded-For": "198.51.100.1, 203.0.113.7",
					"CF-Connecting-IP": "198.51.100.1",
				}),
				env,
			),
		).toBe("203.0.113.7");
		expect(
			getClientIp(headers({ "X-Forwarded-For": "198.51.100.1" }), env),
		).toBeNull();
	});

	it("falls back to the legacy chain without configuration", () => {
		expect(
			getClientIp(
				headers({ "X-Forwarded-For": "198.51.100.1, 203.0.113.7" }),
				{},
			),
		).toBe("198.51.100.1");
		expect(getClientIp(headers({ "X-Real-IP": "203.0.113.7" }), {})).toBe(
			"203.0.113.7",
		);
	});
});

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

describe("clientIpRateLimitKey", () => {
	it("puts two addresses in one IPv6 /64 into the same bucket", () => {
		const a = clientIpRateLimitKey("2001:db8:1:2::1");
		const b = clientIpRateLimitKey("2001:DB8:1:2:ffff:ffff:ffff:fffe");
		expect(a).toBe("2001:db8:1:2::/64");
		expect(b).toBe(a);
	});

	it("keeps different IPv6 /64s in different buckets", () => {
		expect(clientIpRateLimitKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
		expect(clientIpRateLimitKey("2001:db8:1:2::1")).not.toBe(
			clientIpRateLimitKey("2001:db8:1:3::1"),
		);
	});

	it("keeps IPv4 and IPv4-mapped IPv6 as the IPv4 address", () => {
		expect(clientIpRateLimitKey("198.51.100.7")).toBe("198.51.100.7");
		expect(clientIpRateLimitKey("::ffff:198.51.100.7")).toBe("198.51.100.7");
		expect(clientIpRateLimitKey("::ffff:c633:6407")).toBe("198.51.100.7");
		expect(clientIpRateLimitKey("198.51.100.8")).not.toBe(
			clientIpRateLimitKey("198.51.100.7"),
		);
	});

	it.each([
		null,
		undefined,
		"",
		"unknown",
		"198.51.100.7, 10.0.0.1",
		"2001:db8::/64",
	])("rejects %j", (input) => {
		expect(clientIpRateLimitKey(input)).toBeNull();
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
