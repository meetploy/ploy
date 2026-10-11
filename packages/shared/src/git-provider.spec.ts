import { describe, expect, test } from "vitest";

import {
	buildPloyPushCommands,
	getCommitUrl,
	getPullRequestUrl,
	getRepositoryWebUrl,
	isGitHubRepository,
	isPloyRepository,
	isValidRepoSlug,
	maskGitRemoteUrl,
	parseTtl,
	toRepoSlug,
} from "./git-provider.js";

describe("git provider helpers", () => {
	test("treats repositories without a provider as GitHub", () => {
		expect(isGitHubRepository({ url: "https://github.com/a/b" })).toBe(true);
		expect(isPloyRepository({ url: "https://github.com/a/b" })).toBe(false);
		expect(isPloyRepository({ provider: "ploy" })).toBe(true);
		expect(isGitHubRepository(null)).toBe(false);
	});

	test("builds GitHub links and none for Ploy Git", () => {
		const github = { provider: "github", url: "https://github.com/a/b" };
		expect(getRepositoryWebUrl(github)).toBe("https://github.com/a/b");
		expect(getCommitUrl(github, "abc")).toBe(
			"https://github.com/a/b/commit/abc",
		);
		expect(getPullRequestUrl(github, 4)).toBe("https://github.com/a/b/pull/4");
		const ploy = { provider: "ploy", url: "https://org.example/x.git" };
		expect(getCommitUrl(ploy, "abc")).toBeNull();
		expect(getPullRequestUrl(ploy, 1)).toBeNull();
	});

	test("masks credentials in remote URLs", () => {
		expect(maskGitRemoteUrl("https://t:secret.jwt@git.example/o/r.git")).toBe(
			"https://••••••@git.example/o/r.git",
		);
		expect(maskGitRemoteUrl("https://git.example/o/r.git")).toBe(
			"https://git.example/o/r.git",
		);
	});

	test("builds push commands", () => {
		expect(buildPloyPushCommands("https://x/r.git", "main")).toEqual({
			addRemote: "git remote add ploy https://x/r.git",
			setUrl: "git remote set-url ploy https://x/r.git",
			push: "git push -u ploy main",
		});
	});

	test("parses TTLs", () => {
		expect(parseTtl("1h")).toBe(3600);
		expect(parseTtl("30d")).toBe(2592000);
		expect(parseTtl("90")).toBe(90);
		expect(parseTtl("0h")).toBeNull();
		expect(parseTtl("soon")).toBeNull();
	});

	test("validates and derives repository slugs", () => {
		expect(isValidRepoSlug("my-app")).toBe(true);
		expect(isValidRepoSlug("My App")).toBe(false);
		expect(isValidRepoSlug("-bad")).toBe(false);
		expect(isValidRepoSlug("a..b")).toBe(false);
		expect(toRepoSlug("My Cool App!")).toBe("my-cool-app");
	});
});
