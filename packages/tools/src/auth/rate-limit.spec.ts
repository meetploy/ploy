import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("counts each key in its own window", async () => {
	const limiter = createMemoryRateLimiter();
	expect(await limiter.hit("a", 1, 60)).toEqual({
		allowed: true,
		retryAfter: 60,
	});
	vi.advanceTimersByTime(20_000);
	expect(await limiter.hit("a", 1, 60)).toEqual({
		allowed: false,
		retryAfter: 40,
	});
	expect((await limiter.hit("b", 1, 60)).allowed).toBe(true);
	vi.advanceTimersByTime(40_000);
	expect((await limiter.hit("a", 1, 60)).allowed).toBe(true);
});

test("forgets the oldest window when it is full", async () => {
	const limiter = createMemoryRateLimiter(2);
	for (const key of ["a", "b", "c"]) {
		await limiter.hit(key, 1, 60);
	}
	expect((await limiter.hit("c", 1, 60)).allowed).toBe(false);
	expect((await limiter.hit("b", 1, 60)).allowed).toBe(false);
	expect((await limiter.hit("a", 1, 60)).allowed).toBe(true);
});

test("looks for windows that are over once a minute, not on every request", async () => {
	const remove = vi.spyOn(Map.prototype, "delete");
	const iterate = vi.spyOn(Map.prototype, Symbol.iterator);
	const limiter = createMemoryRateLimiter();
	for (let i = 0; i < 100; i++) {
		await limiter.hit(`key-${String(i)}`, 1, 30);
	}
	expect(iterate).toHaveBeenCalledTimes(1);
	remove.mockClear();
	vi.advanceTimersByTime(60_000);
	await limiter.hit("later", 1, 30);
	expect(iterate).toHaveBeenCalledTimes(2);
	expect(remove).toHaveBeenCalledWith("key-0");
	expect(remove).toHaveBeenCalledWith("key-99");
});
