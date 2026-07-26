import { describe, expect, it } from "vitest";

import { getPairCandidate, isApexDomain } from "./domain-pair.js";

describe("isApexDomain", () => {
	it("accepts a simple apex", () => {
		expect(isApexDomain("example.com")).toBe(true);
	});

	it("accepts an apex on a multi-part TLD", () => {
		expect(isApexDomain("example.co.uk")).toBe(true);
	});

	it("rejects the www form", () => {
		expect(isApexDomain("www.example.com")).toBe(false);
	});

	it("rejects a deeper subdomain", () => {
		expect(isApexDomain("api.example.com")).toBe(false);
	});

	it("rejects a bare public suffix", () => {
		expect(isApexDomain("co.uk")).toBe(false);
		expect(isApexDomain("com")).toBe(false);
	});

	it("is case and trailing-dot insensitive", () => {
		expect(isApexDomain("Example.COM")).toBe(true);
		expect(isApexDomain("example.com.")).toBe(true);
	});

	it("rejects empty input", () => {
		expect(isApexDomain("")).toBe(false);
		expect(isApexDomain("   ")).toBe(false);
	});
});

describe("getPairCandidate", () => {
	it("pairs an apex with its www form", () => {
		expect(getPairCandidate("example.com")).toEqual({
			apex: "example.com",
			www: "www.example.com",
			given: "apex",
		});
	});

	it("pairs a www form back to its apex", () => {
		expect(getPairCandidate("www.example.com")).toEqual({
			apex: "example.com",
			www: "www.example.com",
			given: "www",
		});
	});

	it("handles a multi-part TLD apex", () => {
		expect(getPairCandidate("example.co.uk")).toEqual({
			apex: "example.co.uk",
			www: "www.example.co.uk",
			given: "apex",
		});
	});

	it("handles a multi-part TLD www form", () => {
		expect(getPairCandidate("www.example.co.uk")).toEqual({
			apex: "example.co.uk",
			www: "www.example.co.uk",
			given: "www",
		});
	});

	it("returns null for a non-www subdomain", () => {
		expect(getPairCandidate("api.example.com")).toBeNull();
	});

	it("returns null for a www of a subdomain", () => {
		expect(getPairCandidate("www.api.example.com")).toBeNull();
	});

	it("returns null for a bare public suffix", () => {
		expect(getPairCandidate("co.uk")).toBeNull();
	});

	it("normalizes case and trailing dots", () => {
		expect(getPairCandidate("WWW.Example.com.")).toEqual({
			apex: "example.com",
			www: "www.example.com",
			given: "www",
		});
	});

	it("returns null for empty input", () => {
		expect(getPairCandidate("")).toBeNull();
	});
});
