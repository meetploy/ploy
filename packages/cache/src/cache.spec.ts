import { beforeEach, describe, expect, it, vi } from "vitest";

import { drainSWRCache, getSWRCache } from "./cache.js";

const { redisStorage, redisClient } = vi.hoisted(() => {
	const storage = new Map<string, string>();
	return {
		redisStorage: storage,
		redisClient: {
			get: vi.fn((key: string) => Promise.resolve(storage.get(key) ?? null)),
			set: vi.fn((key: string, value: string, _mode: string, _ttl: number) => {
				storage.set(key, value);
				return Promise.resolve("OK");
			}),
		},
	};
});

vi.mock("./redis.js", () => ({
	redisClient,
}));

vi.mock("@meetploy/logger", () => ({
	logger: {
		error: vi.fn(),
		warn: vi.fn(),
	},
}));

vi.mock("@meetploy/shared", () => ({
	ExpiringMemoryCache: class ExpiringMemoryCache<T> {
		private readonly entries = new Map<
			string,
			{ value: T; expiresAt: number }
		>();

		public get(key: string): T | null {
			const now = Date.now();
			const entry = this.entries.get(key);
			if (!entry) {
				return null;
			}
			if (entry.expiresAt <= now) {
				this.entries.delete(key);
				return null;
			}
			this.entries.delete(key);
			this.entries.set(key, entry);
			return entry.value;
		}

		public set(key: string, value: T, ttlMs: number): void {
			const now = Date.now();
			this.entries.delete(key);
			this.entries.set(key, {
				value,
				expiresAt: now + ttlMs,
			});
		}
	},
}));

describe("getSWRCache", () => {
	beforeEach(() => {
		redisStorage.clear();
		redisClient.get.mockClear();
		redisClient.set.mockClear();
		process.env.NODE_ENV = "development";
		vi.useRealTimers();
	});

	it.each([false, true])(
		"drains a background refresh before closing dependencies (failure: %s)",
		async (fail) => {
			vi.useFakeTimers();
			const key = `drain-refresh-${String(fail)}`;
			const options = { freshSeconds: 1, staleSeconds: 10 };
			await getSWRCache(key, () => Promise.resolve("old"), options);
			vi.advanceTimersByTime(1_500);
			let finish!: () => void;
			const refresh = new Promise<string>((resolve, reject) => {
				finish = () =>
					fail ? reject(new Error("refresh failed")) : resolve("new");
			});
			expect(await getSWRCache(key, () => refresh, options)).toBe("old");
			const closed = vi.fn();
			const shutdown = drainSWRCache().then(closed);
			await Promise.resolve();
			expect(closed).not.toHaveBeenCalled();
			finish();
			await shutdown;
			expect(closed).toHaveBeenCalledOnce();
			await drainSWRCache();
		},
	);

	it("drains foreground loads through the final cache write", async () => {
		let finishWrite!: () => void;
		redisClient.set.mockImplementationOnce(
			() =>
				new Promise<string>((resolve) => {
					finishWrite = () => resolve("OK");
				}),
		);
		const loading = getSWRCache("drain-write", () => Promise.resolve("value"), {
			freshSeconds: 1,
			staleSeconds: 10,
		});
		await vi.waitFor(() => expect(finishWrite).toBeTypeOf("function"));
		const closed = vi.fn();
		const shutdown = drainSWRCache().then(closed);
		await Promise.resolve();
		expect(closed).not.toHaveBeenCalled();
		finishWrite();
		await Promise.all([loading, shutdown]);
		expect(closed).toHaveBeenCalledOnce();
	});

	it("serves stale data when refresh fails inside the outage window", async () => {
		vi.useFakeTimers();
		const key = "deployment-resolver:test.example";
		const options = {
			freshSeconds: 10,
			staleSeconds: 10,
			staleIfErrorSeconds: 120,
		};

		const initial = await getSWRCache(
			key,
			() => Promise.resolve({ version: 1 }),
			options,
		);
		expect(initial).toEqual({ version: 1 });

		vi.advanceTimersByTime(25_000);

		const stale = await getSWRCache(
			key,
			() => Promise.reject(new Error("origin unavailable")),
			options,
		);

		expect(stale).toEqual({ version: 1 });
	});

	it("falls back to in-process cache when Redis reads fail", async () => {
		const key = "dns-resolver:organization-domain:example.com";
		const options = {
			freshSeconds: 30,
			staleSeconds: 30,
			staleIfErrorSeconds: 120,
		};

		const first = await getSWRCache(
			key,
			() => Promise.resolve({ domain: "example.com" }),
			options,
		);
		expect(first).toEqual({ domain: "example.com" });
		expect(redisClient.set).toHaveBeenCalled();

		redisClient.get.mockRejectedValueOnce(new Error("redis down"));

		const second = await getSWRCache(
			key,
			() => Promise.resolve({ domain: "should-not-be-used" }),
			options,
		);

		expect(second).toEqual({ domain: "example.com" });
	});

	it("does not let a background refresh satisfy a foreground load", async () => {
		vi.useFakeTimers();
		const key = "deployment-resolver:must-refresh.example";
		const options = {
			freshSeconds: 10,
			staleSeconds: 10,
			staleIfErrorSeconds: 120,
		};

		const initial = await getSWRCache(
			key,
			() => Promise.resolve({ version: 1 }),
			options,
		);
		expect(initial).toEqual({ version: 1 });

		vi.advanceTimersByTime(15_000);

		let rejectRefresh: ((error: Error) => void) | undefined;
		const refreshPromise = new Promise<{ version: number }>(
			(_resolve, reject) => {
				rejectRefresh = reject;
			},
		);

		const stale = await getSWRCache(key, () => refreshPromise, options);
		expect(stale).toEqual({ version: 1 });

		vi.advanceTimersByTime(10_000);

		const foregroundLoad = getSWRCache(
			key,
			() => Promise.resolve({ version: 2 }),
			options,
		);

		rejectRefresh?.(new Error("background refresh failed"));

		await expect(foregroundLoad).resolves.toEqual({ version: 2 });
	});

	it("drops expired local fallback entries instead of serving them forever", async () => {
		vi.useFakeTimers();
		const key = "deployment-resolver:expires.example";
		const options = {
			freshSeconds: 1,
			staleSeconds: 1,
			staleIfErrorSeconds: 1,
		};

		const initial = await getSWRCache(
			key,
			() => Promise.resolve({ version: 1 }),
			options,
		);
		expect(initial).toEqual({ version: 1 });

		redisClient.get.mockRejectedValue(new Error("redis down"));
		vi.advanceTimersByTime(3_100);

		const refreshed = await getSWRCache(
			key,
			() => Promise.resolve({ version: 2 }),
			options,
		);

		expect(refreshed).toEqual({ version: 2 });
	});
});
