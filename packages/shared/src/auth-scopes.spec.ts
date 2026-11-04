import { describe, expect, it } from "vitest";

import {
	isValidAuthScope,
	mergeAuthScopes,
	parseAuthScopes,
} from "./auth-scopes.js";

describe("auth scopes", () => {
	it("splits on spaces, commas and newlines without duplicates", () => {
		expect(parseAuthScopes(" repo,read:org\nrepo  ")).toEqual([
			"repo",
			"read:org",
		]);
		expect(parseAuthScopes("")).toEqual([]);
	});

	it("validates RFC 6749 scope tokens", () => {
		expect(isValidAuthScope("repo")).toBe(true);
		expect(
			isValidAuthScope("https://www.googleapis.com/auth/calendar.readonly"),
		).toBe(true);
		for (const invalid of ["", "a b", 'a"b', "a\\b", "a,b", "é"]) {
			expect(isValidAuthScope(invalid), invalid).toBe(false);
		}
		expect(isValidAuthScope("a".repeat(257))).toBe(false);
	});

	it("always keeps the identity scopes first", () => {
		expect(mergeAuthScopes("github", ["user:email", "repo"])).toEqual([
			"read:user",
			"user:email",
			"repo",
		]);
		expect(mergeAuthScopes("google", null)).toEqual([
			"openid",
			"email",
			"profile",
		]);
		expect(mergeAuthScopes("apple", ["repo"])).toEqual(["name", "email"]);
	});
});
