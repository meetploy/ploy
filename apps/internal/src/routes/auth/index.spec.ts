import { describe, expect, it, vi } from "vitest";

import { parsePublicOrigin, redisRateLimiter } from "./index.js";

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));

vi.mock("@/redis.js", () => ({
	redisClient: {
		multi: () => ({
			set() {
				return this;
			},
			incr() {
				return this;
			},
			ttl() {
				return this;
			},
			exec,
		}),
	},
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
		exec.mockResolvedValueOnce([
			[null, null],
			[null, 31],
			[null, 120],
		]);
		await expect(redisRateLimiter.hit("k", 30, 300)).resolves.toEqual({
			allowed: false,
			retryAfter: 120,
		});
	});

	it("fails open when Redis errors", async () => {
		exec.mockRejectedValueOnce(new Error("down"));
		await expect(redisRateLimiter.hit("k", 30, 300)).resolves.toEqual({
			allowed: true,
			retryAfter: 0,
		});
	});
});
