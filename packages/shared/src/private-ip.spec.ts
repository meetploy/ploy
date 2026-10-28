import { describe, expect, test } from "vitest";

import { isPrivateIpAddress } from "./private-ip.js";

describe("isPrivateIpAddress", () => {
	test("flags private, loopback, link-local, CGNAT and metadata IPv4", () => {
		for (const ip of [
			"0.0.0.0",
			"10.1.2.3",
			"100.64.0.1",
			"100.127.255.255",
			"127.0.0.1",
			"169.254.169.254",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"192.0.2.10",
			"198.18.0.1",
			"224.0.0.1",
			"255.255.255.255",
		]) {
			expect(isPrivateIpAddress(ip), ip).toBe(true);
		}
	});

	test("flags non-public IPv6, including mapped and NAT64 private IPv4", () => {
		for (const ip of [
			"::",
			"::1",
			"[::1]",
			"fe80::1",
			"fc00::1",
			"fd00:ec2::254",
			"ff02::1",
			"2001:db8::1",
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:169.254.169.254",
			"64:ff9b::10.0.0.1",
			"2002:0a00:0001::1",
			"fe80::1%eth0",
		]) {
			expect(isPrivateIpAddress(ip), ip).toBe(true);
		}
	});

	test("fails closed on anything that is not an IP literal", () => {
		for (const ip of [
			"",
			"localhost",
			"ns1.example.com",
			"1.2.3",
			"1.2.3.256",
			"1:2:3",
			"1::2::3",
		]) {
			expect(isPrivateIpAddress(ip), ip).toBe(true);
		}
	});

	test("accepts public addresses", () => {
		for (const ip of [
			"8.8.8.8",
			"1.1.1.1",
			"172.32.0.1",
			"100.128.0.1",
			"205.251.192.1",
			"2001:4860:4860::8888",
			"2606:4700:4700::1111",
			"::ffff:8.8.8.8",
			"64:ff9b::8.8.8.8",
		]) {
			expect(isPrivateIpAddress(ip), ip).toBe(false);
		}
	});
});
