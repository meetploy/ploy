import { createRequire } from "node:module";

import { describe, expect, test } from "vitest";

const require = createRequire(import.meta.url);
const { isBlockedIp, buildAllowlist, isAllowlisted } =
	require("./egress-proxy.cjs") as {
		isBlockedIp: (ip: string) => boolean;
		buildAllowlist: (allow?: string, aiUrl?: string) => Set<string>;
		isAllowlisted: (host: string, port: string, allow: Set<string>) => boolean;
	};

describe("isBlockedIp", () => {
	test("blocks private, loopback, link-local and metadata", () => {
		for (const ip of [
			"10.0.0.5",
			"172.16.4.4",
			"172.31.255.255",
			"192.168.1.1",
			"127.0.0.1",
			"169.254.169.254", // cloud metadata
			"100.64.0.1", // CGNAT
			"0.0.0.0",
			"::1",
			"fe80::1",
			"fd00::1",
			"::ffff:10.0.0.1", // IPv4-mapped private
		]) {
			expect(isBlockedIp(ip), ip).toBe(true);
		}
	});

	test("allows public addresses", () => {
		for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700::1"]) {
			expect(isBlockedIp(ip), ip).toBe(false);
		}
	});

	test("fails closed on garbage", () => {
		expect(isBlockedIp("not-an-ip")).toBe(true);
		expect(isBlockedIp("")).toBe(true);
	});
});

describe("allowlist", () => {
	test("derives host:port from the AI URL", () => {
		const allow = buildAllowlist(
			undefined,
			"http://host.docker.internal:4003/ai",
		);
		expect(isAllowlisted("host.docker.internal", "4003", allow)).toBe(true);
		expect(isAllowlisted("host.docker.internal", "4004", allow)).toBe(false);
	});

	test("parses explicit allow entries with default https port", () => {
		const allow = buildAllowlist("example.com,api.internal:9000", undefined);
		expect(isAllowlisted("example.com", "443", allow)).toBe(true);
		expect(isAllowlisted("api.internal", "9000", allow)).toBe(true);
		expect(isAllowlisted("evil.com", "443", allow)).toBe(false);
	});
});
