import { describe, expect, test, vi } from "vitest";

import { checkSignupAllowed } from "./signup-guard.js";

import type { SignupGuardDeps } from "./signup-guard.js";
import type { MailDomainVerdict } from "@meetploy/tools/signup-screening";

vi.mock("@meetploy/cache", () => ({
	redisClient: { get: vi.fn(), set: vi.fn() },
}));

function deps(overrides: Partial<SignupGuardDeps> = {}): SignupGuardDeps {
	return {
		blockedDomains: vi.fn(async () => ["blocked.example.org"]),
		hasPendingInvitation: vi.fn(async () => false),
		mailDomainVerdict: vi.fn(async (): Promise<MailDomainVerdict> => "ok"),
		checkIpAbuse: vi.fn(async () => null),
		...overrides,
	};
}

const ip = "203.0.113.7";

describe("checkSignupAllowed", () => {
	test("lets an ordinary address through", async () => {
		const d = deps();
		expect(
			await checkSignupAllowed({ email: "Jane@Gmail.com", ip }, d),
		).toBeNull();
		expect(d.mailDomainVerdict).toHaveBeenCalledWith("gmail.com", [
			"blocked.example.org",
		]);
		expect(d.checkIpAbuse).toHaveBeenCalledWith(ip);
	});

	test("refuses plus addresses with a 400", async () => {
		expect(
			await checkSignupAllowed({ email: "jane+tag@gmail.com", ip }, deps()),
		).toMatchObject({
			status: 400,
			reason: "plus_address_not_allowed",
			message: expect.stringContaining("plus sign"),
		});
	});

	test("refuses admin-blocked domains and their subdomains", async () => {
		const d = deps();
		expect(
			await checkSignupAllowed({ email: "a@mx.blocked.example.org", ip }, d),
		).toMatchObject({ status: 400, reason: "email_domain_blocked" });
		expect(d.mailDomainVerdict).not.toHaveBeenCalled();
		expect(d.checkIpAbuse).not.toHaveBeenCalled();
	});

	test("refuses domains on the disposable-email list", async () => {
		expect(
			await checkSignupAllowed({ email: "a@mailinator.com", ip }, deps()),
		).toMatchObject({ status: 400, reason: "email_domain_disposable" });
	});

	test("refuses domains that cannot receive mail or use a throwaway mail host", async () => {
		expect(
			await checkSignupAllowed(
				{ email: "a@example.com", ip },
				deps({ mailDomainVerdict: async () => "no_mail" }),
			),
		).toMatchObject({ status: 400, reason: "email_domain_no_mail" });
		expect(
			await checkSignupAllowed(
				{ email: "irx@fresh-inbox.test", ip },
				deps({ mailDomainVerdict: async () => "disposable_mail_host" }),
			),
		).toMatchObject({ status: 400, reason: "email_mail_host_disposable" });
	});

	test("refuses abusive IPs with a 403", async () => {
		expect(
			await checkSignupAllowed(
				{ email: "jane@gmail.com", ip },
				deps({
					checkIpAbuse: async () => ({
						ipAddress: ip,
						abuseConfidenceScore: 90,
					}),
				}),
			),
		).toMatchObject({ status: 403, reason: "ip_abusive" });
	});

	test("ignores IP scores below the threshold", async () => {
		expect(
			await checkSignupAllowed(
				{ email: "jane@gmail.com", ip },
				deps({
					checkIpAbuse: async () => ({
						ipAddress: ip,
						abuseConfidenceScore: 22,
					}),
				}),
			),
		).toBeNull();
	});

	test("lets an address with a pending invitation through every check", async () => {
		const d = deps({
			hasPendingInvitation: vi.fn(async () => true),
			mailDomainVerdict: async () => "no_mail",
			checkIpAbuse: async () => ({ ipAddress: ip, abuseConfidenceScore: 100 }),
		});
		expect(
			await checkSignupAllowed({ email: "a+b@mailinator.com", ip }, d),
		).toBeNull();
		expect(d.hasPendingInvitation).toHaveBeenCalledWith("a+b@mailinator.com");
	});

	test("only looks up invitations when a check fails", async () => {
		const d = deps();
		await checkSignupAllowed({ email: "jane@gmail.com", ip }, d);
		expect(d.hasPendingInvitation).not.toHaveBeenCalled();
	});

	test("fails open when lookups throw", async () => {
		expect(
			await checkSignupAllowed(
				{ email: "jane@gmail.com", ip },
				deps({
					blockedDomains: async () => {
						throw new Error("db down");
					},
					mailDomainVerdict: async () => {
						throw new Error("dns down");
					},
					checkIpAbuse: async () => {
						throw new Error("abuseipdb down");
					},
				}),
			),
		).toBeNull();
	});

	test("leaves a missing email to better-auth's own validation", async () => {
		expect(
			await checkSignupAllowed({ email: undefined, ip }, deps()),
		).toBeNull();
	});
});
