import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createAIToken,
	createDelegatedAIToken,
	verifyAIToken,
	isAIDelegationScope,
} from "./ai-token.js";
import { verifySandboxToken } from "./sandbox-token.js";

const scope = {
	grantId: "grant",
	tenantId: "tenant-☀",
	taskId: "task-🚀",
	models: ["provider/model"],
	maxRequests: 3,
	rate: { requests: 2, windowSeconds: 10 },
};
beforeEach(() => {
	vi.stubEnv("NODE_ENV", "test");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "test-ai-delegation-secret");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});
describe("delegated AI tokens", () => {
	it("round trips UTF-8 scope, preserves ownership and caps expiry to parent", async () => {
		const parent = (await verifyAIToken(
			await createAIToken("project", "deployment", 5000),
		))!;
		const { token, expiresAt } = await createDelegatedAIToken(
			parent,
			scope,
			600,
		);
		expect(expiresAt).toBe(parent.exp);
		expect(await verifyAIToken(token)).toEqual({
			typ: "ai-delegated",
			projectId: "project",
			deploymentId: "deployment",
			exp: parent.exp,
			delegation: scope,
		});
		expect(await verifySandboxToken(token)).toBeNull();
	});
	it("is valid strictly before expiry, never at expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const parent = (await verifyAIToken(await createAIToken("project")))!;
		const { token, expiresAt } = await createDelegatedAIToken(
			parent,
			scope,
			10,
		);
		expect(expiresAt).toBe(Date.now() + 10_000);
		vi.advanceTimersByTime(9999);
		expect(await verifyAIToken(token)).not.toBeNull();
		vi.advanceTimersByTime(1);
		expect(await verifyAIToken(token)).toBeNull();
	});
	it("cannot redelegate or outlive an expired parent", async () => {
		const parent = (await verifyAIToken(await createAIToken("project")))!;
		const { token } = await createDelegatedAIToken(parent, scope, 10);
		await expect(
			createDelegatedAIToken((await verifyAIToken(token))!, scope, 1),
		).rejects.toThrow();
		await expect(
			createDelegatedAIToken({ ...parent, exp: Date.now() - 1 }, scope, 1),
		).rejects.toThrow();
	});
	it.each([0, -1, 601, 1.5, NaN, Infinity])(
		"rejects invalid ttl %s",
		async (ttl) => {
			await expect(
				createDelegatedAIToken(
					{ projectId: "project", exp: Date.now() + 60_000 },
					scope,
					ttl,
				),
			).rejects.toThrow();
		},
	);
	it("rejects payload tampering without accepting legacy broad scope", async () => {
		const { token } = await createDelegatedAIToken(
			{ projectId: "project", exp: Date.now() + 60_000 },
			scope,
			10,
		);
		const [payload, signature] = token.split(".");
		const parsed = JSON.parse(
			Buffer.from(payload, "base64url").toString("utf8"),
		);
		parsed.delegation.models.push("forbidden/model");
		expect(
			await verifyAIToken(
				`${Buffer.from(JSON.stringify(parsed)).toString("base64url")}.${signature}`,
			),
		).toBeNull();
	});
});

it("caps serialized UTF-8 scope at 4096 bytes and returns bounded bearer headers", async () => {
	const bounded = { ...scope, models: [] as string[] };
	while (new TextEncoder().encode(JSON.stringify(bounded)).byteLength <= 4096) {
		bounded.models.push("x".repeat(256));
	}
	expect(isAIDelegationScope(bounded)).toBe(false);
	bounded.models.pop();
	const overhead = new TextEncoder().encode(
		JSON.stringify({ ...bounded, taskId: "" }),
	).byteLength;
	bounded.taskId = "x".repeat(4096 - overhead);
	expect(bounded.taskId.length).toBeLessThanOrEqual(256);
	expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBe(
		4096,
	);
	expect(isAIDelegationScope(bounded)).toBe(true);
	const { token } = await createDelegatedAIToken(
		{
			projectId: "project",
			deploymentId: "deployment",
			exp: Date.now() + 60_000,
		},
		bounded,
		10,
	);
	expect(token.length).toBeLessThan(6200);
	bounded.taskId += "x";
	expect(isAIDelegationScope(bounded)).toBe(false);
	expect(
		isAIDelegationScope({
			...scope,
			models: Array.from({ length: 10 }, () => "🚀".repeat(128)),
		}),
	).toBe(false);
});
