import { describe, expect, test } from "vitest";

import {
	isSignupDomainAutoblockEnabled,
	shouldAutoBlockSignupDomain,
} from "./signup-domain-autoblock.js";

describe("shouldAutoBlockSignupDomain", () => {
	test("blocks a domain whose sign-up emails mostly bounce", () => {
		expect(
			shouldAutoBlockSignupDomain("luxusmail.org", {
				bouncedAddresses: 4,
				bounced: 5,
				delivered: 0,
			}),
		).toBe(true);
		expect(
			shouldAutoBlockSignupDomain("throwaway.example", {
				bouncedAddresses: 3,
				bounced: 3,
				delivered: 3,
			}),
		).toBe(true);
	});

	test("waits for enough different addresses", () => {
		expect(
			shouldAutoBlockSignupDomain("mail.gw", {
				bouncedAddresses: 2,
				bounced: 6,
				delivered: 0,
			}),
		).toBe(false);
	});

	test("keeps a domain that mostly delivers", () => {
		expect(
			shouldAutoBlockSignupDomain("company.example", {
				bouncedAddresses: 15,
				bounced: 15,
				delivered: 390,
			}),
		).toBe(false);
	});

	test("never blocks a large mailbox provider", () => {
		expect(
			shouldAutoBlockSignupDomain("gmail.com", {
				bouncedAddresses: 50,
				bounced: 50,
				delivered: 0,
			}),
		).toBe(false);
	});
});

describe("isSignupDomainAutoblockEnabled", () => {
	test("is off unless explicitly enabled", () => {
		expect(isSignupDomainAutoblockEnabled({})).toBe(false);
		expect(
			isSignupDomainAutoblockEnabled({ EMAIL_BOUNCE_DOMAIN_AUTOBLOCK: "1" }),
		).toBe(false);
		expect(
			isSignupDomainAutoblockEnabled({ EMAIL_BOUNCE_DOMAIN_AUTOBLOCK: "true" }),
		).toBe(true);
		expect(
			isSignupDomainAutoblockEnabled({
				EMAIL_BOUNCE_DOMAIN_AUTOBLOCK: " TRUE ",
			}),
		).toBe(true);
	});
});
