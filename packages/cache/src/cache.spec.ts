import { beforeEach, describe, expect, it, vi } from "vitest";

import { getSWRCache } from "./cache.js";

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

describe("getSWRCache", () => {
	beforeEach(() => {
		redisStorage.clear();
		redisClient.get.mockClear();
		redisClient.set.mockClear();
		process.env.NODE_ENV = "development";
		vi.useRealTimers();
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
});
