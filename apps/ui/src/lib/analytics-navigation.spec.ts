import { describe, expect, it } from "vitest";

import {
	legacyProductAnalyticsHref,
	organizationAnalyticsHref,
	parseProjectAnalyticsView,
	projectAnalyticsHref,
} from "./analytics-navigation";

describe("analytics navigation", () => {
	it("falls back to traffic for unknown views", () => {
		expect(parseProjectAnalyticsView(null)).toBe("traffic");
		expect(parseProjectAnalyticsView("people")).toBe("traffic");
		expect(parseProjectAnalyticsView("product")).toBe("product");
		expect(parseProjectAnalyticsView("web")).toBe("web");
	});

	it("builds canonical project analytics links", () => {
		expect(projectAnalyticsHref("org", "proj")).toBe(
			"/dashboard/org/proj/analytics",
		);
		expect(projectAnalyticsHref("org", "proj", "web")).toBe(
			"/dashboard/org/proj/analytics?view=web",
		);
		expect(projectAnalyticsHref("org", "proj", "product", "people")).toBe(
			"/dashboard/org/proj/analytics?view=product&productView=people",
		);
		expect(projectAnalyticsHref("org", "proj", "web", "people")).toBe(
			"/dashboard/org/proj/analytics?view=web",
		);
	});

	it("redirects legacy product analytics routes preserving subviews", () => {
		expect(legacyProductAnalyticsHref("org", "proj", {})).toBe(
			"/dashboard/org/proj/analytics?view=product",
		);
		expect(
			legacyProductAnalyticsHref("org", "proj", { view: "settings" }),
		).toBe("/dashboard/org/proj/analytics?view=product&productView=settings");
		expect(
			legacyProductAnalyticsHref("org", "proj", {
				view: ["funnels", "retention"],
				ref: "email",
			}),
		).toBe(
			"/dashboard/org/proj/analytics?view=product&productView=funnels&ref=email",
		);
		expect(
			legacyProductAnalyticsHref("org", "proj", { productView: "people" }),
		).toBe("/dashboard/org/proj/analytics?view=product&productView=people");
	});

	it("builds organization analytics links", () => {
		expect(organizationAnalyticsHref("org")).toBe("/dashboard/org/analytics");
		expect(organizationAnalyticsHref("org", true)).toBe(
			"/dashboard/org/analytics?view=product",
		);
	});
});
