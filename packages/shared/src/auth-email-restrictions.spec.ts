import { describe, expect, test } from "vitest";

import {
	DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
	findBlockedEmailDomain,
	isAllowedSignupEmail,
	isPlusAddress,
	normalizeAllowedSignupEmail,
	parseAllowedSignupEmailInput,
	normalizeBlockedEmailDomain,
	parseBlockedEmailDomains,
	sanitizeBlockedEmailDomains,
	signupEmailRestriction,
} from "./auth-email-restrictions.js";

describe("normalizeBlockedEmailDomain", () => {
	test.each([
		["mailinator.com", "mailinator.com"],
		["  MailInator.COM ", "mailinator.com"],
		["@duck.com", "duck.com"],
		["example.co.uk.", "example.co.uk"],
		["sub-domain.example.io", "sub-domain.example.io"],
		["bücher.de", "xn--bcher-kva.de"],
		["xn--bcher-kva.de", "xn--bcher-kva.de"],
	])("accepts %j as %j", (input, domain) => {
		expect(normalizeBlockedEmailDomain(input)).toEqual({ ok: true, domain });
	});

	test.each([
		"",
		"   ",
		"localhost",
		"com",
		"user@mailinator.com",
		"https://mailinator.com",
		"mailinator.com/path",
		"mail inator.com",
		"-mailinator.com",
		"mailinator-.com",
		"mailinator..com",
		"*.mailinator.com",
		"mailinator.123",
		"mailinator.c",
		`${"a".repeat(64)}.com`,
		`${"a.".repeat(127)}com`,
	])("rejects %j", (input) => {
		expect(normalizeBlockedEmailDomain(input).ok).toBe(false);
	});
});

describe("sanitizeBlockedEmailDomains", () => {
	test("normalizes, dedupes, drops invalid entries and sorts", () => {
		expect(
			sanitizeBlockedEmailDomains([
				"Yopmail.com",
				"duck.com",
				"yopmail.com",
				"not a domain",
				42,
				"@DUCK.COM",
			]),
		).toEqual(["duck.com", "yopmail.com"]);
	});
});

describe("parseBlockedEmailDomains", () => {
	test("reads a stored JSON array", () => {
		expect(parseBlockedEmailDomains('["b.com","A.com"]')).toEqual([
			"a.com",
			"b.com",
		]);
		expect(parseBlockedEmailDomains("[]")).toEqual([]);
	});

	test("returns null for a missing or unreadable value", () => {
		expect(parseBlockedEmailDomains(null)).toBeNull();
		expect(parseBlockedEmailDomains(undefined)).toBeNull();
		expect(parseBlockedEmailDomains("not json")).toBeNull();
		expect(parseBlockedEmailDomains('{"domains":[]}')).toBeNull();
	});
});

describe("DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS", () => {
	test("is valid, normalized, sorted and includes duck.com", () => {
		expect(
			sanitizeBlockedEmailDomains(DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS),
		).toEqual([...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS]);
		for (const domain of [
			"duck.com",
			"mailinator.com",
			"guerrillamail.com",
			"10minutemail.com",
			"temp-mail.org",
			"yopmail.com",
		]) {
			expect(DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS).toContain(domain);
		}
	});
});

describe("isPlusAddress", () => {
	test("detects a plus sign in the local part only", () => {
		expect(isPlusAddress("a+1@gmail.com")).toBe(true);
		expect(isPlusAddress("+@gmail.com")).toBe(true);
		expect(isPlusAddress("a@gmail.com")).toBe(false);
		expect(isPlusAddress("a@plus+domain.com")).toBe(false);
		expect(isPlusAddress("no-at-sign")).toBe(false);
	});
});

describe("findBlockedEmailDomain", () => {
	const blocked = ["duck.com", "mailinator.com"];

	test("matches the domain and its subdomains, case-insensitively", () => {
		expect(findBlockedEmailDomain("me@duck.com", blocked)).toBe("duck.com");
		expect(findBlockedEmailDomain("me@DUCK.Com", blocked)).toBe("duck.com");
		expect(findBlockedEmailDomain("me@a.b.mailinator.com", blocked)).toBe(
			"mailinator.com",
		);
		expect(findBlockedEmailDomain("me@duck.com.", blocked)).toBe("duck.com");
		expect(findBlockedEmailDomain("me@x.com", ["X.COM"])).toBe("x.com");
	});

	test("does not match lookalike or parent domains", () => {
		expect(findBlockedEmailDomain("me@notduck.com", blocked)).toBeNull();
		expect(findBlockedEmailDomain("me@duck.com.evil.io", blocked)).toBeNull();
		expect(findBlockedEmailDomain("me@com", blocked)).toBeNull();
		expect(findBlockedEmailDomain("me@gmail.com", blocked)).toBeNull();
		expect(findBlockedEmailDomain("me@gmail.com", [])).toBeNull();
	});
});

describe("signupEmailRestriction", () => {
	const defaults = {
		allowPlusAddresses: false,
		blockDisposableEmails: true,
		blockedDomains: ["duck.com"],
	};

	test("refuses plus addresses and blocked domains with the defaults", () => {
		expect(signupEmailRestriction("a+1@gmail.com", defaults)).toBe(
			"plus_address_not_allowed",
		);
		expect(signupEmailRestriction("me@duck.com", defaults)).toBe(
			"email_domain_blocked",
		);
		expect(signupEmailRestriction("me@gmail.com", defaults)).toBeNull();
	});

	test("each switch turns its check off independently", () => {
		expect(
			signupEmailRestriction("a+1@gmail.com", {
				...defaults,
				allowPlusAddresses: true,
			}),
		).toBeNull();
		expect(
			signupEmailRestriction("a+1@duck.com", {
				...defaults,
				allowPlusAddresses: true,
			}),
		).toBe("email_domain_blocked");
		expect(
			signupEmailRestriction("me@duck.com", {
				...defaults,
				blockDisposableEmails: false,
			}),
		).toBeNull();
	});
});

describe("allowed sign-up emails", () => {
	test("normalizes addresses and @domain entries", () => {
		expect(normalizeAllowedSignupEmail(" Jane+Test@Example.COM ")).toEqual({
			ok: true,
			entry: "jane+test@example.com",
		});
		expect(normalizeAllowedSignupEmail("@Corp.Example")).toEqual({
			ok: true,
			entry: "@corp.example",
		});
		for (const invalid of [
			"",
			"jane",
			"jane@",
			"a@b@c.com",
			"@",
			"x y@a.com",
		]) {
			expect(normalizeAllowedSignupEmail(invalid).ok).toBe(false);
		}
	});

	test("parses lists and reports invalid entries", () => {
		expect(
			parseAllowedSignupEmailInput("a@x.com, @corp.example\nA@X.com;nope"),
		).toEqual({
			entries: ["a@x.com", "@corp.example"],
			errors: ['"nope" is not an email address or @domain'],
		});
	});

	test("matches exact addresses and exactly the listed domains", () => {
		const allowed = ["jane@example.com", "@corp.example"];
		expect(isAllowedSignupEmail("JANE@example.com", allowed)).toBe(true);
		expect(isAllowedSignupEmail("bob@corp.example", allowed)).toBe(true);
		expect(isAllowedSignupEmail("bob@eu.corp.example", allowed)).toBe(false);
		expect(isAllowedSignupEmail("bob@example.com", allowed)).toBe(false);
		expect(isAllowedSignupEmail("bob@example.com", [])).toBe(false);
		expect(isAllowedSignupEmail("bob@example.com", undefined)).toBe(false);
	});
});
