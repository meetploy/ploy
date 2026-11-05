import { describe, expect, it } from "vitest";

import {
	cookieDomainCandidates,
	cookieDomainError,
	cookieDomainShapeError,
	isOriginWithinCookieDomain,
	normalizeCookieDomain,
	platformCookieDomains,
	type CookieDomainCoverage,
} from "./cookie-domain.js";

const PLATFORM = platformCookieDomains({ CUSTOM_DOMAIN: "deploy.example.net" });

function own(domain: string, extra: Partial<CookieDomainCoverage> = {}) {
	return {
		domain,
		verified: true,
		serving: true,
		projectId: "project",
		organizationId: "org",
		...extra,
	};
}

function check(domain: string, covered: CookieDomainCoverage[]) {
	return cookieDomainError({
		domain,
		projectId: "project",
		organizationId: "org",
		covered,
		platformDomains: PLATFORM,
	});
}

describe("cookieDomainShapeError", () => {
	it.each([
		"com",
		"co.uk",
		"github.io",
		"127.0.0.1",
		"exa_mple.com",
		"",
		"ploy.app",
		"shop.ploy.app",
		"meetploy.app",
		"acme.ploy.email",
		"deploy.example.net",
		"preview.deploy.example.net",
		"example.net",
	])("rejects %s", (domain) => {
		expect(cookieDomainShapeError(domain, PLATFORM)).not.toBeNull();
	});

	it.each(["example.com", "app.example.co.uk", "shop.example.com"])(
		"accepts %s",
		(domain) => {
			expect(cookieDomainShapeError(domain, PLATFORM)).toBeNull();
		},
	);
});

describe("cookieDomainError", () => {
	it("accepts a verified custom domain or a parent of one", () => {
		expect(check("example.com", [own("app.example.com")])).toBeNull();
		expect(check("app.example.com", [own("app.example.com")])).toBeNull();
	});

	it("requires a verified domain the project serves", () => {
		expect(check("example.com", [])).not.toBeNull();
		expect(
			check("example.com", [own("app.example.com", { verified: false })]),
		).not.toBeNull();
		expect(
			check("example.com", [own("app.example.com", { serving: false })]),
		).not.toBeNull();
		expect(
			check("example.com", [
				own("app.example.com", { projectId: "sibling-project" }),
			]),
		).not.toBeNull();
	});

	it("rejects a domain that covers another organization's verified custom domain", () => {
		expect(
			check("example.com", [
				own("app.example.com"),
				own("shop.example.com", {
					projectId: "other",
					organizationId: "other-org",
					verified: true,
				}),
			]),
		).toContain("another organization");
	});

	it("rejects platform domains even when covered", () => {
		expect(check("ploy.app", [own("shop.ploy.app")])).not.toBeNull();
	});
});

describe("cookieDomainCandidates", () => {
	it("lists each verified host and its parents down to the registrable domain", () => {
		expect(
			cookieDomainCandidates(
				["a.b.example.com", "shop.example.co.uk", "x.ploy.app"],
				PLATFORM,
			),
		).toEqual([
			"example.com",
			"b.example.com",
			"example.co.uk",
			"a.b.example.com",
			"shop.example.co.uk",
		]);
	});
});

describe("isOriginWithinCookieDomain", () => {
	const reference = "https://app.example.com";

	it("accepts sibling origins on the same scheme and port", () => {
		expect(
			isOriginWithinCookieDomain(
				"https://api.example.com",
				"example.com",
				reference,
			),
		).toBe(true);
		expect(
			isOriginWithinCookieDomain(
				"https://example.com",
				"example.com",
				reference,
			),
		).toBe(true);
	});

	it.each([
		"http://api.example.com",
		"https://api.example.com:8443",
		"https://evilexample.com",
		"https://example.com.evil.com",
		"https://api.example.com/path",
		"not a url",
	])("rejects %s", (origin) => {
		expect(isOriginWithinCookieDomain(origin, "example.com", reference)).toBe(
			false,
		);
	});
});

describe("normalizeCookieDomain", () => {
	it("lowercases and strips surrounding dots", () => {
		expect(normalizeCookieDomain(" .Example.COM. ")).toBe("example.com");
	});
});
describe("foreign cookie-domain claims", () => {
	it.each([true, false])(
		"ignores a pending foreign claim until verified (serving=%s)",
		(serving) => {
			const claim = own("random.example.com", {
				projectId: "attacker-project",
				organizationId: "attacker-org",
				verified: false,
				serving,
			});
			const covered = [own("app.example.com"), claim];
			expect(check("example.com", covered)).toBeNull();
			claim.verified = true;
			expect(check("example.com", covered)).toContain("another organization");
		},
	);
	it.each([{ verified: false }, { serving: false }])(
		"still requires the project's own verified serving domain (%j)",
		(extra) => {
			expect(
				check("example.com", [
					own("app.example.com", extra),
					own("random.example.com", {
						projectId: "attacker-project",
						organizationId: "attacker-org",
						verified: false,
					}),
				]),
			).toContain("must be a verified custom domain");
		},
	);
});
