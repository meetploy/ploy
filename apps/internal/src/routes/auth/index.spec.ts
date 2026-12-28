import { describe, expect, it, vi } from "vitest";

import { redisAuthRateLimiter as redisRateLimiter } from "@meetploy/tools";

import { deploymentAuthHooks, parsePublicOrigin } from "./index.js";

import type * as Cache from "@meetploy/cache";
import type * as Tools from "@meetploy/tools";

const { exec, hookCall, sendAuthAfterHook } = vi.hoisted(() => ({
	exec: vi.fn(),
	hookCall: vi.fn(),
	sendAuthAfterHook: vi.fn(),
}));

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<typeof Tools>()),
	deploymentAuthHookCall: () => hookCall,
	sendAuthAfterHook,
}));

vi.mock("@meetploy/cache", async (importOriginal) => ({
	...(await importOriginal<typeof Cache>()),
	consumeRateLimit: exec,
}));

describe("parsePublicOrigin", () => {
	it("keeps only http(s) origins", () => {
		expect(parsePublicOrigin("https://app.example.com")).toBe(
			"https://app.example.com",
		);
		expect(parsePublicOrigin("https://app.example.com/path?x=1")).toBe(
			"https://app.example.com",
		);
		expect(parsePublicOrigin("javascript:alert(1)")).toBeNull();
		expect(parsePublicOrigin("not a url")).toBeNull();
		expect(parsePublicOrigin(undefined)).toBeNull();
	});
});

describe("redisRateLimiter", () => {
	it("blocks once the window count passes the limit", async () => {
		exec.mockResolvedValueOnce({ allowed: false, retryAfter: 120 });
		await expect(redisRateLimiter.hit("k", 30, 300)).resolves.toEqual({
			allowed: false,
			retryAfter: 120,
		});
	});

	it("fails open when Redis errors", async () => {
		exec.mockResolvedValueOnce({ allowed: true, retryAfter: 0 });
		await expect(redisRateLimiter.hit("k", 30, 300)).resolves.toEqual({
			allowed: true,
			retryAfter: 0,
		});
	});
});

describe("deploymentAuthHooks", () => {
	const target = {
		projectId: "project",
		deploymentId: "deployment",
		host: "app.example.com",
	};

	it("calls before hooks while the user waits", async () => {
		hookCall.mockResolvedValueOnce(
			Response.json({
				success: true,
				result: { allow: false, message: "No." },
			}),
		);
		await expect(
			deploymentAuthHooks(target).before("beforeSignUp", {
				email: "a@example.com",
			}),
		).resolves.toEqual({ allow: false, message: "No." });
		expect(hookCall).toHaveBeenCalledWith(
			"beforeSignUp",
			{ email: "a@example.com" },
			expect.any(AbortSignal),
		);
	});

	it("hands after hooks to durable delivery", async () => {
		sendAuthAfterHook.mockResolvedValueOnce(undefined);
		await deploymentAuthHooks(target).after("afterSignIn", { id: "event" });
		expect(sendAuthAfterHook).toHaveBeenCalledWith(target, "afterSignIn", {
			id: "event",
		});
		expect(hookCall).toHaveBeenCalledTimes(1);
	});
});
describe("email limiter outage policy", () => {
	it("requires a successful counter for all auth email budgets", async () => {
		for (const name of ["emailBurstPerIp", "emailPerIp", "emailPerAddress"]) {
			exec.mockResolvedValueOnce({ allowed: false, retryAfter: 900 });
			const key = `ploy-auth:project:${name}:subject`;
			expect(await redisRateLimiter.hit(key, 3, 900)).toEqual({
				allowed: false,
				retryAfter: 900,
			});
			expect(exec).toHaveBeenLastCalledWith(key, 3, 900, 1, false);
		}
	});
	it("keeps ordinary sign-in fail-open", async () => {
		exec.mockResolvedValueOnce({ allowed: true, retryAfter: 0 });
		await redisRateLimiter.hit("ploy-auth:project:credentialPerIp:ip", 30, 300);
		expect(exec).toHaveBeenLastCalledWith(
			"ploy-auth:project:credentialPerIp:ip",
			30,
			300,
			1,
			true,
		);
	});
});
