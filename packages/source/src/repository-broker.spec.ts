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
