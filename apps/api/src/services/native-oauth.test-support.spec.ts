import { describe, expect, it } from "vitest";

import { isNativeOAuthTestDatabaseUrl } from "./native-oauth.test-support.js";

describe("native auth local test database guard", () => {
	it.each([
		"postgres://postgres:pw@localhost:5433/ploytest",
		"postgresql://postgres:pw@127.0.0.1:5433/ploytest_cloud_foundations",
		"postgres://localhost:5433/ploytest_ci_123",
	])("accepts only explicit local PostgreSQL fixture database: %s", (value) => {
		expect(isNativeOAuthTestDatabaseUrl(value)).toBe(true);
	});
	it.each([
		undefined,
		"not a url",
		"https://localhost:5433/ploytest",
		"file:///ploytest",
		"postgres://production.example/ploytest",
		"postgres://localhost.evil.example/ploytest",
		"postgres://127.1:5433/ploytest",
		"postgres://localhost:5433/ploy",
		"postgres://localhost:5433/production",
		"postgres://localhost:5433/ploytest/other",
		"postgres://localhost:5433/ploytest_",
		"postgres://localhost:5433/ploytest_Prod",
		"postgres://localhost:5433/ploytest-ci",
		"postgres://localhost:5433/ploytest?host=production.example",
		"postgres://localhost:5433/ploytest#fragment",
		"postgres://localhost:5433/ploytest%2Fproduction",
	])("rejects unsafe or non-fixture database: %s", (value) => {
		expect(isNativeOAuthTestDatabaseUrl(value)).toBe(false);
	});
});
