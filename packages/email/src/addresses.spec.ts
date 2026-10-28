import { describe, expect, test } from "vitest";

import {
	formatMailbox,
	normalizeDomain,
	parseMailbox,
	subdomainLabelError,
	suggestSubdomainLabel,
} from "./addresses.js";

describe("parseMailbox", () => {
	test("parses a bare address and lowercases the domain", () => {
		expect(parseMailbox("Hello@Acme.COM")).toEqual({
			name: null,
			localPart: "Hello",
			domain: "acme.com",
			address: "Hello@acme.com",
		});
	});

	test("parses a display name", () => {
		expect(parseMailbox('"Acme Billing" <billing@acme.ploy.email>')).toEqual({
			name: "Acme Billing",
			localPart: "billing",
			domain: "acme.ploy.email",
			address: "billing@acme.ploy.email",
		});
	});

	test.each([
		"no-at-sign",
		"@acme.com",
		"a b@acme.com",
		"user@localhost",
		"Evil <user@acme.com>\r\nBcc: x@y.com",
	])("rejects %s", (value) => {
		expect(parseMailbox(value)).toBeNull();
	});
});

describe("formatMailbox", () => {
	test("quotes ASCII display names", () => {
		expect(
			formatMailbox({
				name: 'Acme "HQ"',
				localPart: "hi",
				domain: "acme.com",
				address: "hi@acme.com",
			}),
		).toBe('"Acme \\"HQ\\"" <hi@acme.com>');
	});

	test("encodes non-ASCII display names", () => {
		expect(
			formatMailbox({
				name: "Café",
				localPart: "hi",
				domain: "acme.com",
				address: "hi@acme.com",
			}),
		).toBe("=?UTF-8?B?Q2Fmw6k=?= <hi@acme.com>");
	});
});

describe("subdomain labels", () => {
	test("accepts a plain label", () => {
		expect(subdomainLabelError("acme-store")).toBeNull();
	});

	test.each(["ab", "-acme", "acme-", "Acme", "postmaster", "paypal-help"])(
		"rejects %s",
		(label) => {
			expect(subdomainLabelError(label)).not.toBeNull();
		},
	);

	test("suggests a slug from the organization name", () => {
		expect(suggestSubdomainLabel("Acme Store, Inc.", "Org123")).toBe(
			"acme-store-inc",
		);
	});

	test("falls back to an opaque label for protected names", () => {
		expect(suggestSubdomainLabel("PayPal Security", "AbC123")).toBe("o-abc123");
	});
});

test("normalizeDomain strips a trailing dot and rejects garbage", () => {
	expect(normalizeDomain("Mail.Acme.com.")).toBe("mail.acme.com");
	expect(normalizeDomain("not a domain")).toBeNull();
});
