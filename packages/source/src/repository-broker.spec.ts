import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	issueSelectedRepositoryCredential,
	revokeSelectedRepositoryCredential,
} from "./repository-broker.js";

const mint = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => ({
	error: vi.fn(),
	warn: vi.fn(),
	info: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({ getGitHubAppInstallationCredential: mint }));
vi.mock("@meetploy/logger", () => ({ logger: log }));
describe("selected repository credentials", () => {
	beforeEach(() => {
		mint.mockResolvedValue({
			token: "installation-token",
			expiresAt: new Date(Date.now() + 3600000).toISOString(),
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});
	it.each([
		["read", { contents: "read", metadata: "read" }],
		["push", { contents: "write", metadata: "read" }],
		["pr", { contents: "read", metadata: "read", pull_requests: "write" }],
	] as const)(
		"narrows %s to one repo and minimum explicit permissions",
		async (operation, permissions) => {
			const result = await issueSelectedRepositoryCredential(42, 99, operation);
			expect(mint).toHaveBeenCalledWith(42, {
				repositoryIds: [99],
				permissions,
			});
			expect(result.credentialExpiresAt).toBeGreaterThan(Date.now() + 3500000);
			expect(result).not.toHaveProperty("expiresAt");
		},
	);
	describe("scope of a project's own App", () => {
		const repositories = [{ id: 99 }];
		const issue = async (scope: object | undefined) => {
			mint.mockResolvedValue({
				token: "installation-token",
				expiresAt: new Date(Date.now() + 3600000).toISOString(),
				scope,
			});
			return await issueSelectedRepositoryCredential(42, 99, "pr", undefined, {
				appId: "1",
				privateKey: "fixture",
			});
		};
		it.each([
			[
				"with metadata read",
				{ contents: "read", metadata: "read", pull_requests: "write" },
			],
			[
				"without metadata in the answer",
				{ contents: "read", pull_requests: "write" },
			],
		])("accepts exactly the requested permissions %s", async (_name, p) => {
			expect((await issue({ permissions: p, repositories })).token).toBe(
				"installation-token",
			);
		});
		const exact = {
			contents: "read",
			metadata: "read",
			pull_requests: "write",
		};
		it.each([
			["no answer", undefined],
			["no permissions", { repositories }],
			[
				"metadata write",
				{ permissions: { ...exact, metadata: "write" }, repositories },
			],
			[
				"another permission",
				{ permissions: { ...exact, issues: "read" }, repositories },
			],
			[
				"a missing permission",
				{ permissions: { contents: "read" }, repositories },
			],
			[
				"a lower permission",
				{ permissions: { ...exact, pull_requests: "read" }, repositories },
			],
			[
				"no repository list",
				{ permissions: exact, repository_selection: "selected" },
			],
			["an empty list", { permissions: exact, repositories: [] }],
			["another repository", { permissions: exact, repositories: [{ id: 1 }] }],
			[
				"a second repository",
				{ permissions: exact, repositories: [...repositories, { id: 1 }] },
			],
		])("revokes and refuses a token with %s", async (_name, scope) => {
			const request = vi.fn(async () => new Response(null, { status: 204 }));
			vi.stubGlobal("fetch", request);
			await expect(issue(scope)).rejects.toThrow("exactly the requested scope");
			expect(request).toHaveBeenCalledTimes(1);
		});
	});
	it("never falls back to owner OAuth or broad installation access", async () => {
		mint.mockResolvedValue(null);
		await expect(
			issueSelectedRepositoryCredential(42, 99, "read"),
		).rejects.toThrow("unavailable");
		expect(mint).toHaveBeenCalledTimes(1);
	});
	it("rejects invalid or unexpectedly long upstream lifetime, revoking the minted token", async () => {
		const request = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", request);
		for (const expiresAt of [
			"invalid",
			new Date(0).toISOString(),
			new Date(Date.now() + 7200000).toISOString(),
		]) {
			mint.mockResolvedValue({ token: "installation-token", expiresAt });
			await expect(
				issueSelectedRepositoryCredential(42, 99, "read"),
			).rejects.toThrow("expiry");
		}
		expect(request).toHaveBeenCalledTimes(3);
		expect(log.error).not.toHaveBeenCalled();
	});
	it("logs a refused token it could not revoke, without the token", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("network down");
			}),
		);
		mint.mockResolvedValue({
			token: "installation-token",
			expiresAt: "invalid",
		});
		await expect(
			issueSelectedRepositoryCredential(42, 99, "refs"),
		).rejects.toThrow("expiry");
		expect(log.error).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(log.error.mock.calls)).not.toContain(
			"installation-token",
		);
	});
	it("actually deletes the upstream token, never just a local row", async () => {
		const request = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", request);
		expect(await revokeSelectedRepositoryCredential("installation-token")).toBe(
			true,
		);
		expect(request).toHaveBeenCalledWith(
			"https://api.github.com/installation/token",
			expect.objectContaining({
				method: "DELETE",
				headers: expect.objectContaining({
					Authorization: "Bearer installation-token",
				}),
			}),
		);
	});
	it("reports upstream deletion failure without claiming revocation", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 500 })),
		);
		expect(await revokeSelectedRepositoryCredential("installation-token")).toBe(
			false,
		);
	});
});
