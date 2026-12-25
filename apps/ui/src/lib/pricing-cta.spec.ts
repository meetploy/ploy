import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DOCS_URL, pricingCta } from "./pricing-cta";

const appDir = join(import.meta.dirname, "../app");
const visitor = { signedIn: false };

describe("pricingCta", () => {
	it("sends visitors to sign-up for both cloud plans", () => {
		expect(pricingCta("Free", visitor)).toEqual({
			label: "Get Started",
			href: "/signup",
		});
		expect(pricingCta("Pro", visitor)).toEqual({
			label: "Start 7-day trial",
			href: "/signup",
		});
	});

	it("opens the organization's billing settings for signed-in people", () => {
		expect(
			pricingCta("Pro", { signedIn: true, organizationId: "org123" }).href,
		).toBe("/dashboard/org123/settings/billing");
	});

	it("falls back to the dashboard until the organization is known", () => {
		expect(pricingCta("Pro", { signedIn: true }).href).toBe("/dashboard");
		expect(pricingCta("Free", { signedIn: true }).href).toBe("/dashboard");
	});

	it("sends every viewer to the docs for self-hosting", () => {
		for (const signedIn of [true, false]) {
			expect(pricingCta("Self-Host", { signedIn })).toEqual({
				label: "View Docs",
				href: DOCS_URL,
			});
		}
	});

	it.each([
		["/signup", "signup/page.tsx"],
		["/enterprise", "enterprise/page.tsx"],
		["/dashboard", "dashboard/page.tsx"],
		[
			"/dashboard/org/settings/billing",
			"dashboard/[orgId]/settings/billing/page.tsx",
		],
	])("%s is a page of this app", (_href, file) => {
		expect(existsSync(join(appDir, file))).toBe(true);
	});
});
