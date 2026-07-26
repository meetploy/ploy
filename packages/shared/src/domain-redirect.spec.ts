import { describe, expect, it } from "vitest";

import {
	buildRedirectUrl,
	getRedirectTargetHost,
	normalizeRedirectTarget,
	REDIRECT_STATUS_CODE,
} from "./domain-redirect.js";

describe("REDIRECT_STATUS_CODE", () => {
	it("is a permanent, method-preserving redirect", () => {
		expect(REDIRECT_STATUS_CODE).toBe(308);
	});
});

describe("normalizeRedirectTarget", () => {
	it("prefixes a bare hostname with https", () => {
		expect(normalizeRedirectTarget("example.com")).toBe("https://example.com");
	});

	it("trims surrounding whitespace", () => {
		expect(normalizeRedirectTarget("  example.com  ")).toBe(
			"https://example.com",
		);
	});

	it("keeps an explicit http scheme", () => {
		expect(normalizeRedirectTarget("http://example.com")).toBe(
			"http://example.com",
		);
	});

	it("strips the trailing slash from a bare origin", () => {
		expect(normalizeRedirectTarget("https://example.com/")).toBe(
			"https://example.com",
		);
	});

	it("preserves a path", () => {
		expect(normalizeRedirectTarget("example.com/docs")).toBe(
			"https://example.com/docs",
		);
	});

	it("preserves a query string", () => {
		expect(normalizeRedirectTarget("example.com/?ref=old")).toBe(
			"https://example.com/?ref=old",
		);
	});

	it("drops the hash", () => {
		expect(normalizeRedirectTarget("example.com/docs#intro")).toBe(
			"https://example.com/docs",
		);
	});

	it("rejects a javascript: target", () => {
		expect(() => normalizeRedirectTarget("javascript:alert(1)")).toThrow(
			/http:\/\/ or https:\/\//,
		);
	});

	it("rejects other non-http schemes", () => {
		expect(() => normalizeRedirectTarget("ftp://example.com")).toThrow(
			/http:\/\/ or https:\/\//,
		);
		expect(() => normalizeRedirectTarget("data:text/html,hi")).toThrow(
			/http:\/\/ or https:\/\//,
		);
	});

	it("rejects an empty target", () => {
		expect(() => normalizeRedirectTarget("   ")).toThrow(/must not be empty/);
	});

	it("rejects a target without a hostname", () => {
		expect(() => normalizeRedirectTarget("https://")).toThrow();
	});
});

describe("getRedirectTargetHost", () => {
	it("returns the lowercased hostname", () => {
		expect(getRedirectTargetHost("https://Example.COM/docs")).toBe(
			"example.com",
		);
	});

	it("works for a bare hostname", () => {
		expect(getRedirectTargetHost("example.com")).toBe("example.com");
	});

	it("returns null for an invalid target", () => {
		expect(getRedirectTargetHost("javascript:alert(1)")).toBeNull();
	});
});

describe("buildRedirectUrl", () => {
	it("preserves path and query", () => {
		expect(buildRedirectUrl("https://example.com", "/blog", "?x=1")).toBe(
			"https://example.com/blog?x=1",
		);
	});

	it("handles a root request", () => {
		expect(buildRedirectUrl("https://example.com", "/", "")).toBe(
			"https://example.com/",
		);
	});

	it("preserves a deep path", () => {
		expect(buildRedirectUrl("https://example.com", "/a/b/c.html", "")).toBe(
			"https://example.com/a/b/c.html",
		);
	});

	it("treats a target path as a prefix", () => {
		expect(buildRedirectUrl("https://example.com/legacy", "/blog", "")).toBe(
			"https://example.com/legacy/blog",
		);
	});

	it("keeps the target path verbatim for a root request", () => {
		expect(buildRedirectUrl("https://example.com/legacy", "/", "")).toBe(
			"https://example.com/legacy",
		);
	});

	it("ignores a trailing slash on the target path", () => {
		expect(buildRedirectUrl("https://example.com/legacy/", "/blog", "")).toBe(
			"https://example.com/legacy/blog",
		);
	});

	it("lets the incoming query win over the target query", () => {
		expect(
			buildRedirectUrl("https://example.com/?ref=old", "/blog", "?x=1"),
		).toBe("https://example.com/blog?x=1");
	});

	it("falls back to the target query when the request has none", () => {
		expect(buildRedirectUrl("https://example.com/?ref=old", "/blog", "")).toBe(
			"https://example.com/blog?ref=old",
		);
	});

	it("accepts a bare hostname target", () => {
		expect(buildRedirectUrl("example.com", "/blog", "")).toBe(
			"https://example.com/blog",
		);
	});

	it("normalizes a request path missing its leading slash", () => {
		expect(buildRedirectUrl("https://example.com", "blog", "")).toBe(
			"https://example.com/blog",
		);
	});

	it("preserves the port on the target", () => {
		expect(buildRedirectUrl("http://localhost:3000", "/blog", "")).toBe(
			"http://localhost:3000/blog",
		);
	});

	it("passes a percent-encoded path through unchanged", () => {
		// Callers must hand over the raw (still encoded) pathname so the Location
		// header stays a valid URL.
		expect(
			buildRedirectUrl("https://example.com", "/a%20b/c%2Fd", "?q=x%20y"),
		).toBe("https://example.com/a%20b/c%2Fd?q=x%20y");
	});

	it("does not let a request path escape the target origin", () => {
		expect(buildRedirectUrl("https://example.com", "//evil.example", "")).toBe(
			"https://example.com//evil.example",
		);
	});
});
