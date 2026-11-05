import { describe, expect, it, vi } from "vitest";

import {
	deploymentAuthHooks,
	parsePublicOrigin,
	redisRateLimiter,
} from "./index.js";

import type * as Cache from "@meetploy/cache";
import type * as Tools from "@meetploy/tools";

const { exec, handlerInternalFetch } = vi.hoisted(() => ({
	exec: vi.fn(),
	handlerInternalFetch: vi.fn(),
}));

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<typeof Tools>()),
	handlerInternalFetch,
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
	it("calls the hook on the trusted path, pinned to the deployment", async () => {
		handlerInternalFetch.mockResolvedValueOnce(
			Response.json({
				success: true,
				result: { allow: false, message: "No." },
			}),
		);
		const hooks = deploymentAuthHooks({
			projectId: "project",
			deploymentId: "deployment",
			host: "app.example.com",
		});
		await expect(
			hooks.before("beforeSignUp", { email: "a@example.com" }),
		).resolves.toEqual({ allow: false, message: "No." });
		const [host, path, init] = handlerInternalFetch.mock.calls[0] as [
			string,
			string,
			RequestInit,
		];
		expect(host).toBe("app.example.com");
		expect(path).toBe("/_ploy/auth-hook");
		expect(init.headers).toMatchObject({
			"X-Ploy-Auth-Hook": "beforeSignUp",
			"X-Ploy-Host": "app.example.com",
			"X-Ploy-Project-Id": "project",
			"X-Ploy-Deployment-Id": "deployment",
		});
		expect(JSON.parse(init.body as string)).toEqual({
			event: { email: "a@example.com" },
		});
	});
});

describe("auth hook host fallback", () => {
	it("canonicalizes a bare deployment slug without a browser origin", async () => {
		vi.stubEnv("CUSTOM_DOMAIN", "apps.example.test");
		handlerInternalFetch.mockClear();
		handlerInternalFetch.mockResolvedValueOnce(
			Response.json({ success: true, skipped: true }),
		);
		try {
			await deploymentAuthHooks({
				projectId: "project",
				deploymentId: "deployment",
				host: "my-project",
			}).before("beforeSignIn", {});
			expect(handlerInternalFetch).toHaveBeenCalledWith(
				"my-project.apps.example.test",
				"/_ploy/auth-hook",
				expect.objectContaining({
					headers: expect.objectContaining({
						"X-Ploy-Host": "my-project.apps.example.test",
					}),
				}),
			);
		} finally {
			vi.unstubAllEnvs();
		}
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
