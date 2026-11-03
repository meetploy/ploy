import { describe, expect, it } from "vitest";

import { isWebAnalyticsSiteToken } from "@meetploy/shared";

import {
	classifyWebAnalyticsUserAgent,
	createWebAnalyticsSiteToken,
	sanitizeWebAnalyticsPath,
	sanitizeWebAnalyticsReferrer,
} from "./web-analytics.js";

describe("sanitizeWebAnalyticsPath", () => {
	it.each([
		["/pricing", "/pricing"],
		["/docs/?q=secret#token", "/docs/"],
		["/a;jsessionid=abc", "/a"],
		["/users/jane%40example.test", "/users/:redacted"],
		["/users/jane@example.test/settings", "/users/:redacted/settings"],
		["/orders/12345678", "/orders/:id"],
		["/blog/2024", "/blog/2024"],
		["/o/9f8b2c3e-1d4a-4b5c-8e9f-0a1b2c3d4e5f", "/o/:id"],
		["/commit/0123456789abcdef0123", "/commit/:id"],
		["/reset/Zx81kLmN0pQr5StUv2WxYz9", "/reset/:token"],
		[
			"/a-very-long-readable-article-slug",
			"/a-very-long-readable-article-slug",
		],
		["/%E0%A4%A", "/:id"],
	])("%s -> %s", (input, expected) => {
		expect(sanitizeWebAnalyticsPath(input)).toBe(expected);
	});

	it.each(["", "pricing", "https://example.test/", "/a b", "/a\\b", "/\u0000"])(
		"rejects %j",
		(input) => {
			expect(sanitizeWebAnalyticsPath(input)).toBeNull();
		},
	);

	it("bounds depth and length", () => {
		const deep = sanitizeWebAnalyticsPath(`/${"a/".repeat(40)}`)!;
		expect(deep.split("/").length).toBeLessThanOrEqual(18);
		expect(deep.endsWith("/…")).toBe(true);
		expect(sanitizeWebAnalyticsPath(`/${"ab-".repeat(200)}`)!.length).toBe(256);
	});
});

describe("sanitizeWebAnalyticsReferrer", () => {
	it("keeps only other hostnames", () => {
		expect(sanitizeWebAnalyticsReferrer("News.Example.org.", "shop.test")).toBe(
			"news.example.org",
		);
		expect(sanitizeWebAnalyticsReferrer("shop.test", "Shop.test")).toBeNull();
		expect(
			sanitizeWebAnalyticsReferrer("https://x.test/?q=1", "shop.test"),
		).toBeNull();
		expect(sanitizeWebAnalyticsReferrer(42, "shop.test")).toBeNull();
	});
});

describe("classifyWebAnalyticsUserAgent", () => {
	it.each([
		[
			"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
			{ device: "mobile", browser: "Safari" },
		],
		[
			"Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0",
			{ device: "desktop", browser: "Edge" },
		],
		[
			"Mozilla/5.0 (iPad; CPU OS 17_0) AppleWebKit/605.1.15 CriOS/130.0 Mobile/15E148 Safari/604.1",
			{ device: "tablet", browser: "Chrome" },
		],
		[
			"Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
			{ device: "desktop", browser: "Firefox" },
		],
	])("%s", (userAgent, expected) => {
		expect(classifyWebAnalyticsUserAgent(userAgent)).toEqual(expected);
	});
});

describe("createWebAnalyticsSiteToken", () => {
	it("creates random, valid, publish-only tokens", () => {
		const a = createWebAnalyticsSiteToken();
		expect(isWebAnalyticsSiteToken(a)).toBe(true);
		expect(createWebAnalyticsSiteToken()).not.toBe(a);
	});
});
