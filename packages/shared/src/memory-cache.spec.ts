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

	it("evicts least recently used entries over the weight budget", () => {
		const cache = new ExpiringMemoryCache<string>(10, 10);
		cache.set("a", "a", 60_000, 4);
		cache.set("b", "b", 60_000, 4);
		expect(cache.get("a")).toBe("a");

		cache.set("c", "c", 60_000, 4);

		expect(cache.get("a")).toBe("a");
		expect(cache.get("b")).toBeNull();
		expect(cache.get("c")).toBe("c");
	});

	it("releases weight when an entry is replaced or deleted", () => {
		const cache = new ExpiringMemoryCache<string>(10, 10);
		cache.set("a", "first", 60_000, 8);
		cache.set("a", "second", 60_000, 8);
		cache.delete("a");
		cache.set("b", "b", 60_000, 6);
		cache.set("c", "c", 60_000, 4);

		expect(cache.get("b")).toBe("b");
		expect(cache.get("c")).toBe("c");
	});

	it("skips entries heavier than the whole budget", () => {
		const cache = new ExpiringMemoryCache<string>(10, 10);
		cache.set("a", "a", 60_000, 4);
		cache.set("huge", "huge", 60_000, 11);

		expect(cache.get("huge")).toBeNull();
		expect(cache.get("a")).toBe("a");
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
