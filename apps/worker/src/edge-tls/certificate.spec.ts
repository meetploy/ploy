import { beforeAll, describe, expect, it } from "vitest";

import { edgeResourceId, inspectCertificate } from "./certificate.js";
import { hasOpenssl, selfSignedCertificate } from "./test-certificates.js";

import type { TestCertificate } from "./test-certificates.js";

describe.skipIf(!hasOpenssl())("inspectCertificate", () => {
	let single: TestCertificate;
	let multi: TestCertificate;

	beforeAll(() => {
		single = selfSignedCertificate(["app.example.com"]);
		multi = selfSignedCertificate(["app.example.com", "www.example.com"]);
	});

	it("accepts a certificate for exactly the hostname", () => {
		const info = inspectCertificate(
			single.chain,
			single.privateKey,
			"app.example.com",
		);
		expect(info.dnsNames).toEqual(["app.example.com"]);
		expect(info.fingerprintSha256).toMatch(/^[0-9A-F:]+$/);
		expect(info.notAfter.getTime()).toBeGreaterThan(Date.now());
	});

	it("rejects other hostnames and extra SANs", () => {
		expect(() =>
			inspectCertificate(single.chain, single.privateKey, "other.example.com"),
		).toThrow(/expected other\.example\.com/);
		expect(() =>
			inspectCertificate(multi.chain, multi.privateKey, "app.example.com"),
		).toThrow(/covers app\.example\.com, www\.example\.com/);
	});

	it("rejects a mismatched private key", () => {
		expect(() =>
			inspectCertificate(single.chain, multi.privateKey, "app.example.com"),
		).toThrow(/private key/);
	});

	it("rejects expired certificates", () => {
		expect(() =>
			inspectCertificate(
				single.chain,
				single.privateKey,
				"app.example.com",
				new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
			),
		).toThrow(/expired/);
	});
});

describe("edgeResourceId", () => {
	it("is stable, case-insensitive and a valid resource ID", () => {
		const id = edgeResourceId("App.Example.com");
		expect(id).toBe(edgeResourceId("app.example.com"));
		expect(id).toMatch(/^pe-[0-9a-f]{40}$/);
		expect(edgeResourceId("*.meetploy.app")).not.toBe(
			edgeResourceId("meetploy.app"),
		);
	});
});
