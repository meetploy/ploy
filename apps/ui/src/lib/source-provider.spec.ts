import { describe, expect, test } from "vitest";

import {
	parseSourceProvider,
	resolveDefaultSourceProvider,
} from "./source-provider";

describe("resolveDefaultSourceProvider", () => {
	test("always uses GitHub when Ploy Git is disabled", () => {
		expect(
			resolveDefaultSourceProvider({
				cookie: "ploy",
				hasGitHubAccount: false,
				codeStorageEnabled: false,
			}),
		).toBe("github");
	});

	test("prefers the remembered choice", () => {
		expect(
			resolveDefaultSourceProvider({
				cookie: "ploy",
				hasGitHubAccount: true,
				codeStorageEnabled: true,
			}),
		).toBe("ploy");
		expect(
			resolveDefaultSourceProvider({
				cookie: "github",
				hasGitHubAccount: false,
				codeStorageEnabled: true,
			}),
		).toBe("github");
	});

	test("falls back to Ploy Git for users without GitHub", () => {
		expect(
			resolveDefaultSourceProvider({
				cookie: undefined,
				hasGitHubAccount: false,
				codeStorageEnabled: true,
			}),
		).toBe("ploy");
		expect(
			resolveDefaultSourceProvider({
				cookie: "bogus",
				hasGitHubAccount: true,
				codeStorageEnabled: true,
			}),
		).toBe("github");
	});

	test("parses cookie values", () => {
		expect(parseSourceProvider("ploy")).toBe("ploy");
		expect(parseSourceProvider("gitlab")).toBeNull();
	});
});
