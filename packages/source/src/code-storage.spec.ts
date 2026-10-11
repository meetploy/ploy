import { afterEach, describe, expect, test, vi } from "vitest";

import {
	buildStorageRepoId,
	isCodeStorageConfigured,
	isGitHubSyncEnabled,
	isLocalGitConfigured,
	isPloyGitEnabled,
	joinAuthenticatedUrl,
	redactUrlCredentials,
	splitAuthenticatedUrl,
} from "./code-storage.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("configuration", () => {
	test("is disabled without credentials or a local directory", () => {
		vi.stubEnv("PIERRE_ORG", "");
		vi.stubEnv("PIERRE_PRIVATE_KEY", "");
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", "");
		expect(isCodeStorageConfigured()).toBe(false);
		expect(isPloyGitEnabled()).toBe(false);
	});

	test("prefers the hosted backend over the local one", () => {
		vi.stubEnv("PIERRE_ORG", "acme");
		vi.stubEnv("PIERRE_PRIVATE_KEY", "key");
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", "/tmp/x");
		expect(isCodeStorageConfigured()).toBe(true);
		expect(isLocalGitConfigured()).toBe(false);
		expect(isGitHubSyncEnabled()).toBe(false);
		vi.stubEnv("PIERRE_GITHUB_SYNC_ENABLED", "true");
		expect(isGitHubSyncEnabled()).toBe(true);
	});

	test("enables the local backend in development", () => {
		vi.stubEnv("PIERRE_ORG", "");
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", "/tmp/x");
		expect(isLocalGitConfigured()).toBe(true);
		expect(isPloyGitEnabled()).toBe(true);
		expect(isGitHubSyncEnabled()).toBe(false);
	});
});

describe("url helpers", () => {
	test("namespaces repositories by organization", () => {
		expect(buildStorageRepoId("org1", "app")).toBe("org1/app");
	});

	test("redacts credentials", () => {
		expect(
			redactUrlCredentials(
				"fatal: unable to access 'https://t:eyJ.secret@acme.example/o/r.git/'",
			),
		).toBe("fatal: unable to access 'https://***@acme.example/o/r.git/'");
	});

	test("splits and joins authenticated URLs", () => {
		const credentials = splitAuthenticatedUrl(
			"https://t:abc.def@acme.example/o/r.git",
		);
		expect(credentials).toEqual({
			cloneUrl: "https://acme.example/o/r.git",
			username: "t",
			token: "abc.def",
		});
		expect(joinAuthenticatedUrl(credentials)).toBe(
			"https://t:abc.def@acme.example/o/r.git",
		);
	});
});
