import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	consumeDailyQuota,
	consumeRecipientQuota,
	reserveDailyQuota,
} from "./quotas.js";

const { exec, multi } = vi.hoisted(() => {
	const exec = vi.fn();
	const chain = {
		set: vi.fn().mockReturnThis(),
		incrby: vi.fn().mockReturnThis(),
		ttl: vi.fn().mockReturnThis(),
		exec,
	};
	return { exec, multi: vi.fn(() => chain) };
});
vi.mock(
	"@meetploy/cache",
	async () => await vi.importActual("../../cache/src/rate-limit.js"),
);
vi.mock("../../cache/src/redis.js", () => ({ redisClient: { multi } }));
vi.mock("@meetploy/logger", () => ({ logger: { warn: vi.fn() } }));
beforeEach(() => {
	vi.clearAllMocks();
});
afterEach(() => {
	vi.useRealTimers();
});
describe("email quota availability", () => {
	test("fails closed when Redis rejects", async () => {
		exec.mockRejectedValue(new Error("offline"));
		expect(await consumeDailyQuota("org", "auth", 100)).toBe(false);
	});
	test.each([
		null,
		[
			[null, "OK"],
			[new Error("incr failed"), null],
			[null, 3600],
		],
		[
			[null, "OK"],
			[null, "invalid"],
			[null, 3600],
		],
		[
			[null, "OK"],
			[null, 1],
			[null, -1],
		],
	])("fails closed on an invalid transaction: %j", async (result) => {
		exec.mockResolvedValue(result);
		expect(await consumeDailyQuota("org", "auth", 100)).toBe(false);
	});
	test("times out instead of sending without a reservation", async () => {
		vi.useFakeTimers();
		exec.mockReturnValue(new Promise(() => {}));
		const result = consumeDailyQuota("org", "auth", 100);
		await vi.advanceTimersByTimeAsync(500);
		expect(await result).toBe(false);
	});
	test("permits the boundary and denies the next recipient", async () => {
		exec
			.mockResolvedValueOnce([
				[null, "OK"],
				[null, 100],
				[null, 3600],
			])
			.mockResolvedValueOnce([
				[null, "OK"],
				[null, 101],
				[null, 3600],
			]);
		expect(await consumeDailyQuota("org", "auth", 100, 50)).toBe(true);
		expect(multi().incrby).toHaveBeenCalledWith(expect.any(String), 50);
		expect(await consumeDailyQuota("org", "auth", 100)).toBe(false);
	});
	test("auth mail has a stricter recipient cap and normalizes addresses", async () => {
		exec.mockResolvedValue([
			[null, "OK"],
			[null, 4],
			[null, 3600],
		]);
		expect(await consumeRecipientQuota("org", "USER@EXAMPLE.COM", "auth")).toBe(
			false,
		);
		const key = multi().set.mock.calls.at(-1)?.[0] as string;
		expect(key).not.toContain("USER");
		expect(
			await consumeRecipientQuota("org", "user@example.com", "worker"),
		).toBe(true);
		expect(multi().set.mock.calls.at(-1)?.[0]).toBe(key);
	});
});
test("distinguishes confirmed exhaustion from unavailable counters for notifications", async () => {
	exec.mockResolvedValue([
		[null, "OK"],
		[null, 101],
		[null, 3600],
	]);
	expect(await reserveDailyQuota("org", "organization", 100)).toEqual({
		allowed: false,
		retryAfter: 3600,
	});
	exec.mockRejectedValue(new Error("offline"));
	expect(await reserveDailyQuota("org", "organization", 100)).toMatchObject({
		allowed: false,
		unavailable: true,
	});
	exec.mockResolvedValue(null);
	expect(await reserveDailyQuota("org", "organization", 100)).toMatchObject({
		allowed: false,
		unavailable: true,
	});
	vi.useFakeTimers();
	exec.mockReturnValue(new Promise(() => {}));
	const result = reserveDailyQuota("org", "organization", 100);
	await vi.advanceTimersByTimeAsync(500);
	expect(await result).toMatchObject({ allowed: false, unavailable: true });
});
