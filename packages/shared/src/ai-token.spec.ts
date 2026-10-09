import { beforeEach, describe, expect, it, vi } from "vitest";

import { createAIToken, verifyAIToken } from "./ai-token.js";
import { createSandboxToken } from "./sandbox-token.js";

describe("ai token", () => {
	beforeEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it("round-trips a deployment-scoped token", async () => {
		const token = await createAIToken("project-1", "deployment-1");
		const payload = await verifyAIToken(token);

		expect(payload).toEqual({
			typ: "ai",
			projectId: "project-1",
			deploymentId: "deployment-1",
			exp: expect.any(Number),
		});
	});

	it("supports project-scoped tokens without a deployment id", async () => {
		const token = await createAIToken("project-1");
		const payload = await verifyAIToken(token);

		expect(payload).toEqual({
			typ: "ai",
			projectId: "project-1",
			exp: expect.any(Number),
		});
	});

	it("rejects expired tokens", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

		const token = await createAIToken("project-1", undefined, 1000);
		vi.advanceTimersByTime(1001);

		await expect(verifyAIToken(token)).resolves.toBeNull();
	});

	it("rejects malformed payloads even when signed", async () => {
		const secret = "test-ai-token-secret";
		vi.stubEnv("PLOY_AI_TOKEN_SECRET", secret);

		const payloadB64 = btoa(
			JSON.stringify({
				projectId: 123,
				exp: "not-a-number",
			}),
		)
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			"raw",
			encoder.encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const signature = await crypto.subtle.sign(
			"HMAC",
			key,
			encoder.encode(payloadB64),
		);
		const signatureB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");

		await expect(
			verifyAIToken(`${payloadB64}.${signatureB64}`),
		).resolves.toBeNull();
	});

	it("rejects tokens with extra segments", async () => {
		const token = await createAIToken("project-1");

		await expect(verifyAIToken(`${token}.junk`)).resolves.toBeNull();
	});

	it("requires an explicit secret in production", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("PLOY_AI_TOKEN_SECRET", "");

		await expect(createAIToken("project-1")).rejects.toThrow(
			"PLOY_AI_TOKEN_SECRET must be set in production",
		);
	});

	it("surfaces missing production secret during verification", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("PLOY_AI_TOKEN_SECRET", "");

		await expect(verifyAIToken("invalid.token")).rejects.toThrow(
			"PLOY_AI_TOKEN_SECRET must be set in production",
		);
	});

	it("rejects a sandbox scope token signed with the same secret", async () => {
		await expect(
			verifyAIToken(await createSandboxToken("org", "project")),
		).resolves.toBeNull();
	});
	it("rejects a token at its exact expiration time", async () => {
		vi.useFakeTimers();
		try {
			const token = await createAIToken("project", undefined, 1000);
			vi.advanceTimersByTime(1000);
			await expect(verifyAIToken(token)).resolves.toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});
