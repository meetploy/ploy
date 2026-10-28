import { describe, expect, it } from "vitest";

import {
	branchMatchesIgnorePattern,
	findDeploySkipMarker,
	getDeploySkipReason,
	validateDeploySkipMarkers,
	validateIgnoredBranchesPattern,
} from "./deploy-skip.js";

describe("findDeploySkipMarker", () => {
	it("matches the default markers case-insensitively", () => {
		expect(findDeploySkipMarker("chore: screenshots [skip deploy]")).toBe(
			"[skip deploy]",
		);
		expect(findDeploySkipMarker("docs: typo [Skip CI]")).toBe("[skip ci]");
		expect(findDeploySkipMarker("wip\n\n[ci skip]")).toBe("[ci skip]");
		expect(findDeploySkipMarker("[skip] tweak")).toBe("[skip]");
	});

	it("ignores unbracketed words", () => {
		expect(findDeploySkipMarker("fix: skip empty rows")).toBeNull();
		expect(findDeploySkipMarker(null)).toBeNull();
	});

	it("matches custom markers", () => {
		expect(findDeploySkipMarker("feat: x [no-deploy]", ["[no-deploy]"])).toBe(
			"[no-deploy]",
		);
		expect(findDeploySkipMarker("feat: x", ["  "])).toBeNull();
	});
});

describe("validateIgnoredBranchesPattern", () => {
	it("accepts common branch patterns", () => {
		for (const pattern of [
			"^assets/",
			"^(dependabot|renovate)/.*",
			"^release-v\\d+\\.\\d+$",
			"^feature/[a-z]+-.*$",
			"^(?:wip|tmp)/",
		]) {
			expect(validateIgnoredBranchesPattern(pattern)).toBeNull();
		}
	});

	it("rejects invalid and catastrophic patterns", () => {
		expect(validateIgnoredBranchesPattern("")).not.toBeNull();
		expect(validateIgnoredBranchesPattern("(")).toMatch(/not a valid/);
		expect(validateIgnoredBranchesPattern("^(a+)+$")).toMatch(/nested/);
		expect(validateIgnoredBranchesPattern("^(a|aa)*$")).toMatch(/nested/);
		expect(validateIgnoredBranchesPattern("((a)*)+")).toMatch(/nested/);
		expect(validateIgnoredBranchesPattern(".*a.*b.*c")).toMatch(/at most/);
		expect(validateIgnoredBranchesPattern("(a)\\1")).toMatch(/back-ref/);
		expect(validateIgnoredBranchesPattern("a".repeat(201))).toMatch(/at most/);
	});

	it("treats escaped and class characters as literals", () => {
		expect(validateIgnoredBranchesPattern("^(a\\+)+$")).toBeNull();
		expect(validateIgnoredBranchesPattern("^([+*])+$")).toBeNull();
	});
});

describe("branchMatchesIgnorePattern", () => {
	it("matches unanchored like RegExp.test", () => {
		expect(branchMatchesIgnorePattern("assets/pr-575", "^assets/")).toBe(true);
		expect(branchMatchesIgnorePattern("feat/assets/x", "^assets/")).toBe(false);
		expect(branchMatchesIgnorePattern("feat/assets/x", "assets/")).toBe(true);
	});

	it("never matches with an unsafe or missing pattern", () => {
		expect(branchMatchesIgnorePattern("aaaa", "^(a+)+$")).toBe(false);
		expect(branchMatchesIgnorePattern("main", null)).toBe(false);
	});
});

describe("validateDeploySkipMarkers", () => {
	it("rejects empty, long and too many markers", () => {
		expect(validateDeploySkipMarkers(["[wip]"])).toBeNull();
		expect(validateDeploySkipMarkers([" "])).not.toBeNull();
		expect(validateDeploySkipMarkers(["x".repeat(101)])).not.toBeNull();
		expect(
			validateDeploySkipMarkers(Array.from({ length: 21 }, () => "[x]")),
		).not.toBeNull();
	});
});

describe("getDeploySkipReason", () => {
	it("prefers commit markers and checks every rule set", () => {
		expect(
			getDeploySkipReason({
				branch: "main",
				commitMessage: "feat: x [skip deploy]",
			}),
		).toEqual({ kind: "commit-marker", marker: "[skip deploy]" });

		expect(
			getDeploySkipReason({
				branch: "assets/pr-1",
				commitMessage: "chore: screenshots",
				rules: [{ ignoredBranches: null }, { ignoredBranches: "^assets/" }],
			}),
		).toEqual({ kind: "ignored-branch", pattern: "^assets/" });

		expect(
			getDeploySkipReason({
				branch: "main",
				commitMessage: "feat: x",
				rules: [{ ignoredBranches: "^assets/", skipMarkers: ["[wip]"] }],
			}),
		).toBeNull();
	});
});
