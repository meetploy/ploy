import { afterEach, expect, test, vi } from "vitest";

import { branchBuildLockKey, buildSandboxId, usesSandbox } from "./config.js";

afterEach(() => vi.unstubAllEnvs());
test("defaults to local and restricts an operator rollout by organization", () => {
	vi.stubEnv("BUILD_EXECUTOR", "");
	expect(usesSandbox("org")).toBe(false);
	vi.stubEnv("BUILD_EXECUTOR", "sandbox");
	vi.stubEnv("BUILD_EXECUTOR_ORGANIZATIONS", "");
	expect(usesSandbox("org")).toBe(true);
	vi.stubEnv("BUILD_EXECUTOR_ORGANIZATIONS", "other, org");
	expect(usesSandbox("org")).toBe(true);
	expect(usesSandbox("third")).toBe(false);
	vi.stubEnv("BUILD_EXECUTOR", "typo");
	expect(() => usesSandbox("org")).toThrow();
});
test("branch names cannot collide through sanitization", () => {
	expect(buildSandboxId("p", "feature/a")).not.toBe(
		buildSandboxId("p", "feature-a"),
	);
	expect(branchBuildLockKey("p", "feature/a")).toBe(
		buildSandboxId("p", "feature/a").replace(
			"ploy-build:",
			"deployment:branch:",
		),
	);
});
