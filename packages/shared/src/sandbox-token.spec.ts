import { beforeEach, describe, expect, it, vi } from "vitest";

import { createAIToken, verifyAIToken } from "./ai-token.js";
import {
	createSandboxToken,
	SANDBOX_TOKEN_TTL_MS,
	sandboxTokenEpoch,
	verifySandboxToken,
} from "./sandbox-token.js";

/** Sign an arbitrary payload the way both token kinds are signed. */
async function sign(payload: Record<string, unknown>): Promise<string> {
	const b64 = (s: string) =>
		btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	const payloadB64 = b64(JSON.stringify(payload));
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode("ploy-ai-token-secret-key-change-in-production"),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(payloadB64),
	);
	return `${payloadB64}.${b64(String.fromCharCode(...new Uint8Array(signature)))}`;
}

describe("sandbox token", () => {
	beforeEach(() => {
		vi.unstubAllEnvs();
	});

	it("round-trips with typ sandbox and a one-hour lifetime", async () => {
		const before = Date.now();
		const token = await createSandboxToken("org", "proj", "dep");
		const payload = await verifySandboxToken(token);

		expect(payload).toMatchObject({
			typ: "sandbox",
			organizationId: "org",
			projectId: "proj",
			deploymentId: "dep",
		});
		expect(payload!.exp - before).toBeLessThanOrEqual(
			SANDBOX_TOKEN_TTL_MS + 50,
		);
	});

	it("is not accepted as an AI token", async () => {
		const token = await createSandboxToken("org", "proj");
		await expect(verifyAIToken(token)).resolves.toBeNull();
	});

	it("rejects an older sandbox token without typ as an AI token", async () => {
		const legacy = await sign({
			organizationId: "org",
			projectId: "proj",
			exp: Date.now() + 60_000,
		});
		await expect(verifyAIToken(legacy)).resolves.toBeNull();
		await expect(verifySandboxToken(legacy)).resolves.toMatchObject({
			projectId: "proj",
		});
	});

	it("does not accept an AI token as a sandbox token", async () => {
		const token = await createAIToken("proj");
		await expect(verifySandboxToken(token)).resolves.toBeNull();
	});

	it("rejects a token claiming the other kind", async () => {
		const forged = await sign({
			typ: "ai",
			organizationId: "org",
			projectId: "proj",
			exp: Date.now() + 60_000,
		});
		await expect(verifySandboxToken(forged)).resolves.toBeNull();
	});

	it("changes epoch every half token lifetime", () => {
		const start = sandboxTokenEpoch(0);
		expect(sandboxTokenEpoch(SANDBOX_TOKEN_TTL_MS / 2 - 1)).toBe(start);
		expect(sandboxTokenEpoch(SANDBOX_TOKEN_TTL_MS / 2)).toBe(start + 1);
	});

	it("refuses placeholder or short secrets in production", async () => {
		vi.stubEnv("NODE_ENV", "production");
		for (const secret of ["change_this_ai_token_secret", "too-short"]) {
			vi.stubEnv("PLOY_AI_TOKEN_SECRET", secret);
			await expect(createSandboxToken("org", "proj")).rejects.toThrow(
				"at least 32 characters",
			);
		}
		vi.stubEnv("PLOY_AI_TOKEN_SECRET", "x".repeat(32));
		await expect(createSandboxToken("org", "proj")).resolves.toContain(".");
	});
});
