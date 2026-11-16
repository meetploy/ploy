import { beforeEach, describe, expect, test, vi } from "vitest";

import { RepositoryProvider } from "@meetploy/db";

import { GitHubSourceProvider } from "./github-provider.js";

import type { Repository } from "./types.js";
import type * as Db from "@meetploy/db";

const tokens = vi.hoisted(() => ({
	getGitHubAppInstallationToken: vi.fn(),
	getGitHubToken: vi.fn(),
}));

vi.mock("@meetploy/db", async (importOriginal) => ({
	...(await importOriginal<typeof Db>()),
	...tokens,
}));

function repository(cloneUrl: string): Repository {
	return {
		id: "repo1",
		userId: "owner1",
		provider: RepositoryProvider.GITHUB,
		fullName: "acme/app",
		cloneUrl,
	} as Repository;
}

describe("GitHubSourceProvider clone credentials", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		tokens.getGitHubAppInstallationToken.mockResolvedValue(null);
		tokens.getGitHubToken.mockResolvedValue("owner-token");
	});

	test("returns credentials for a github.com clone URL", async () => {
		const provider = new GitHubSourceProvider(
			repository("https://github.com/acme/app.git"),
		);
		await expect(provider.getCloneCredentials()).resolves.toEqual({
			cloneUrl: "https://github.com/acme/app.git",
			username: "x-access-token",
			token: "owner-token",
		});
	});

	test.each([
		"https://attacker.example/acme/app.git",
		"http://github.com/acme/app.git",
		"https://github.com.attacker.example/acme/app.git",
		"https://github.com:8443/acme/app.git",
	])("never sends a token to %s", async (cloneUrl) => {
		const provider = new GitHubSourceProvider(repository(cloneUrl));
		await expect(provider.getCloneCredentials()).rejects.toThrow(
			/non-GitHub host/,
		);
		await expect(
			provider.getAuthenticatedCloneUrl({ permissions: ["read"] }),
		).rejects.toThrow(/non-GitHub host/);
		expect(tokens.getGitHubToken).not.toHaveBeenCalled();
	});
});
