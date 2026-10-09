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

describe("MemorySWRCache.drain", () => {
	it.each([false, true])(
		"waits for background refresh (failure: %s)",
		async (fail) => {
			vi.useFakeTimers();
			const cache = new MemorySWRCache<string>();
			const options = { freshMs: 1_000, staleMs: 5_000 };
			await cache.get("drain", () => Promise.resolve("old"), options);
			vi.advanceTimersByTime(1_500);
			let finish!: () => void;
			const refresh = new Promise<string>((resolve, reject) => {
				finish = () =>
					fail ? reject(new Error("refresh failed")) : resolve("new");
			});
			expect(await cache.get("drain", () => refresh, options)).toBe("old");
			const closed = vi.fn();
			const shutdown = cache.drain().then(closed);
			await Promise.resolve();
			expect(closed).not.toHaveBeenCalled();
			finish();
			await shutdown;
			expect(closed).toHaveBeenCalledOnce();
			await cache.drain();
			vi.useRealTimers();
		},
	);
});
