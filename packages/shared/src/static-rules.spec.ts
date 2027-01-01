import { describe, expect, it, vi } from "vitest";

import { validateStaticSiteRules } from "./static-rules.js";
import { serveStaticSite } from "./static-site.js";

import type { StaticSiteRules } from "./static-rules.js";

describe("static response rules", () => {
	const rules: StaticSiteRules = {
		headers: {
			"/*": {
				"Content-Security-Policy": "default-src 'self'",
				"X-Source": "all",
			},
			"/data/*": { "Access-Control-Allow-Origin": "*" },
			"/data/feed.json": { "X-Source": "feed" },
		},
		redirects: [{ from: "/old", to: "/café", status: 301 }],
	};

	it("redirects before lookup, keeping the query and applying headers", async () => {
		validateStaticSiteRules(rules);
		const read = vi.fn(async () => null);
		const request = new Request("https://example.com/old?dpl=abc");
		const response = await serveStaticSite(request, "/old", rules, read);
		expect(response.status).toBe(301);
		expect(response.headers.get("Location")).toBe("/caf%C3%A9?dpl=abc");
		expect(response.headers.get("Content-Security-Policy")).toBe(
			"default-src 'self'",
		);
		expect(read).not.toHaveBeenCalled();
	});

	it("matches directory boundaries and lets later headers win", async () => {
		const visit = (path: string) =>
			serveStaticSite(
				new Request(`https://example.com${path}`),
				path,
				rules,
				async () => new Response(null, { status: 304 }),
			);
		const response = await visit("/data/feed.json");
		expect(response.status).toBe(304);
		expect(response.headers.get("X-Source")).toBe("feed");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(
			(await visit("/database/feed.json")).headers.has(
				"Access-Control-Allow-Origin",
			),
		).toBe(false);
	});

	it.each([
		"X-Ploy-Project-Id",
		"Set-Cookie",
		"Content-Length",
		"Content-Encoding",
		"Transfer-Encoding",
		"Souin-Cache-Control",
		"Location",
	])("blocks %s", (name) => {
		expect(() =>
			validateStaticSiteRules({ headers: { "/*": { [name]: "value" } } }),
		).toThrow(/assets.headers/);
	});

	it("rejects unsafe and cyclic settings", () => {
		for (const to of [
			"//evil.test",
			"/\\evil.test",
			"https://evil.test",
			"/old",
			"/../test",
			"/new\r\nX-Test: inject",
		]) {
			expect(() =>
				validateStaticSiteRules({ redirects: [{ from: "/old", to }] }),
			).toThrow(/assets.redirects/);
		}
		expect(() =>
			validateStaticSiteRules({
				redirects: [
					{ from: "/a", to: "/b" },
					{ from: "/b", to: "/a" },
				],
			}),
		).toThrow(/loop/);
		expect(() =>
			validateStaticSiteRules({ headers: { "/*": { "X-Test": "a\r\nb" } } }),
		).toThrow(/assets.headers/);
	});
});
