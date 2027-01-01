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

	it.each(["GET", "HEAD"])(
		"keeps plain and custom %s misses uncached without changing successful responses",
		async (method) => {
			const policy = "public, max-age=31536000, immutable";
			const options = {
				headers: {
					"/*": { "Cache-Control": policy, "Access-Control-Allow-Origin": "*" },
				},
			};
			for (const path of ["/assets/missing.js", "/guide/missing"]) {
				const response = await serveStaticSite(
					new Request(`https://example.com${path}`, { method }),
					path,
					options,
					async (file, status) =>
						file === "/guide/404.html"
							? new Response(method === "HEAD" ? null : "custom", {
									status,
									headers: { "Cache-Control": "public, max-age=3600" },
								})
							: null,
				);
				expect(response.status).toBe(404);
				expect(response.headers.get("Cache-Control")).toBe("no-store");
				expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
				expect(await response.text()).toBe(
					method === "HEAD"
						? ""
						: path.startsWith("/guide/")
							? "custom"
							: "Not Found",
				);
			}
			for (const status of [200, 304]) {
				const response = await serveStaticSite(
					new Request("https://example.com/404.html", { method }),
					"/404.html",
					options,
					async () => new Response(null, { status }),
				);
				expect(response.status).toBe(status);
				expect(response.headers.get("Cache-Control")).toBe(policy);
			}
		},
	);

	it.each([416, 502])(
		"preserves no-store for %s despite a wildcard cache rule",
		async (status) => {
			const request = new Request("https://example.com/media/clip.mp4");
			const response = await serveStaticSite(
				request,
				"/media/clip.mp4",
				{ headers: { "/media/*": { "Cache-Control": "public, max-age=60" } } },
				async () =>
					new Response(null, {
						status,
						headers: { "Cache-Control": "no-store" },
					}),
			);
			expect(response.status).toBe(status);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		},
	);

	it("does not redirect a directory back into its own redirect rule", async () => {
		const request = new Request("https://example.com/docs");
		const response = await serveStaticSite(
			request,
			"/docs",
			{ redirects: [{ from: "/docs/", to: "/docs" }] },
			async (path) =>
				path === "/docs/index.html" ? new Response("docs") : null,
		);
		expect(await response.text()).toBe("docs");
	});

	it("finds the nearest indexed 404 beyond eight ancestors", async () => {
		const path = `/docs/${"deep/".repeat(10)}missing`;
		const response = await serveStaticSite(
			new Request(`https://example.com${path}`),
			path,
			{},
			async (file, status) =>
				file === "/docs/404.html" ? new Response("docs", { status }) : null,
			true,
		);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("docs");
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
