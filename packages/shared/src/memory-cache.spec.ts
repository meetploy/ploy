import { beforeEach, describe, expect, it, vi } from "vitest";

import { ExpiringMemoryCache, MemorySWRCache } from "./memory-cache.js";

describe("memory cache utilities", () => {
	beforeEach(() => {
		vi.useRealTimers();
	});

	it("expires entries from ExpiringMemoryCache", () => {
		vi.useFakeTimers();

		const cache = new ExpiringMemoryCache<string>();
		cache.set("foo", "bar", 1_000);

		expect(cache.get("foo")).toBe("bar");

		vi.advanceTimersByTime(1_001);

		expect(cache.get("foo")).toBeNull();
	});

	it("returns stale values from MemorySWRCache while refreshing", async () => {
		vi.useFakeTimers();

		const cache = new MemorySWRCache<string>();
		const factory = vi
			.fn<() => Promise<string>>()
			.mockResolvedValueOnce("first")
			.mockResolvedValueOnce("second");

		expect(
			await cache.get("foo", factory, { freshMs: 1_000, staleMs: 5_000 }),
		).toBe("first");

		vi.advanceTimersByTime(1_500);

		expect(
			await cache.get("foo", factory, { freshMs: 1_000, staleMs: 5_000 }),
		).toBe("first");

		await vi.runAllTimersAsync();

		expect(
			await cache.get("foo", factory, { freshMs: 1_000, staleMs: 5_000 }),
		).toBe("second");
	});

	it("serves stale values when refresh fails", async () => {
		vi.useFakeTimers();

		const cache = new MemorySWRCache<string>();
		const factory = vi
			.fn<() => Promise<string>>()
			.mockResolvedValueOnce("first")
			.mockRejectedValueOnce(new Error("boom"));

		expect(
			await cache.get("foo", factory, { freshMs: 1_000, staleMs: 5_000 }),
		).toBe("first");

		vi.advanceTimersByTime(1_500);

		expect(
			await cache.get("foo", factory, { freshMs: 1_000, staleMs: 5_000 }),
		).toBe("first");

		await vi.runAllTimersAsync();

		expect(
			await cache.get("foo", factory, { freshMs: 1_000, staleMs: 5_000 }),
		).toBe("first");
	});
});
