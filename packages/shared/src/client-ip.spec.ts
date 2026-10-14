import { describe, expect, it } from "vitest";

import { getClientIp, normalizeClientIp } from "./client-ip.js";

const headers = (values: Record<string, string>) => new Headers(values);

describe("normalizeClientIp", () => {
	it("accepts single IPv4 and IPv6 addresses", () => {
		expect(normalizeClientIp(" 203.0.113.7 ")).toBe("203.0.113.7");
		expect(normalizeClientIp("2001:DB8::1")).toBe("2001:db8::1");
		expect(normalizeClientIp("::ffff:192.0.2.1")).toBe("::ffff:192.0.2.1");
		expect(normalizeClientIp("::1")).toBe("::1");
		expect(normalizeClientIp("fe80::1%eth0")).toBe("fe80::1%eth0");
		expect(normalizeClientIp("2001:db8:0:0:0:0:0:1")).toBe(
			"2001:db8:0:0:0:0:0:1",
		);
	});

	it("rejects lists, ports and garbage", () => {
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
