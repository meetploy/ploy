import { generateKeyPairSync, verify } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createBoundedGitHubAppJwt,
	getGitHubAppInstallationCredential,
} from "./github.js";

vi.mock("./db.js", () => ({ db: {} }));
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKey = keys.privateKey
	.export({ type: "pkcs8", format: "pem" })
	.toString();
describe("durably bounded installation mint admission", () => {
	beforeEach(() => {
		vi.stubEnv("GITHUB_APP_ID", "123");
		vi.stubEnv("GITHUB_APP_PRIVATE_KEY", privateKey);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});
	it("cryptographically pins app JWT expiry to the persisted absolute dispatch deadline", () => {
		const deadline = Date.now() + 120000;
		const result = createBoundedGitHubAppJwt("123", privateKey, deadline);
		const [header, payload, signature] = result.jwt.split(".");
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
		expect(claims.exp).toBe(Math.floor(deadline / 1000));
		expect(claims.iss).toBe("123");
		expect(
			verify(
				"RSA-SHA256",
				Buffer.from(`${header}.${payload}`),
				keys.publicKey,
				Buffer.from(signature, "base64url"),
			),
		).toBe(true);
		expect(result.jwt).not.toContain("PRIVATE KEY");
	});
	it("a paused worker cannot generate a fresh valid mint JWT after its deadline", async () => {
		const initial = Date.now();
		const deadline = initial + 120000;
		vi.spyOn(Date, "now").mockReturnValue(initial + 3900001);
		const request = vi.fn();
		vi.stubGlobal("fetch", request);
		await expect(
			getGitHubAppInstallationCredential(
				42,
				{ repositoryIds: [99], permissions: { contents: "read" } },
				deadline,
			),
		).rejects.toThrow("admission expired");
		expect(request).not.toHaveBeenCalled();
	});
	it("pins the provider request to one installation and the exact requested scope", async () => {
		const deadline = Date.now() + 120000;
		const expiry = new Date(Date.now() + 3600000).toISOString();
		const request = vi.fn(
			async () =>
				new Response(
					JSON.stringify({ token: "installation-only", expires_at: expiry }),
					{ status: 201 },
				),
		);
		vi.stubGlobal("fetch", request);
		expect(
			await getGitHubAppInstallationCredential(
				42,
				{
					repositoryIds: [99],
					permissions: { contents: "read", metadata: "read" },
				},
				deadline,
			),
		).toEqual({ token: "installation-only", expiresAt: expiry });
		const [url, init] = request.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe(
			"https://api.github.com/app/installations/42/access_tokens",
		);
		expect(JSON.parse(String(init.body))).toEqual({
			repository_ids: [99],
			permissions: { contents: "read", metadata: "read" },
		});
		expect(init.redirect).toBe("error");
		expect(JSON.stringify(request.mock.calls)).not.toContain(privateKey);
	});
	it("does not echo upstream payloads or secrets on provider failure", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () => new Response("sensitive-provider-payload", { status: 500 }),
			),
		);
		await expect(
			getGitHubAppInstallationCredential(
				42,
				{ repositoryIds: [99], permissions: { contents: "read" } },
				Date.now() + 120000,
			),
		).rejects.toThrow("GitHub installation credential request failed");
	});
});
