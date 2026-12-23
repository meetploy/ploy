import { Hono } from "hono";
import { Redis } from "ioredis";

import { createCacheStore } from "@/cache-store.js";

import { logger } from "@meetploy/logger";

// Cache pricing constants
// const CACHE_OPERATION_RATE = new Decimal("0.0000005"); // $0.50 / 1M operations

interface CacheGetRequest {
	cacheId: string;
	cacheName: string;
	organizationId: string;
	key: string;
}

interface CacheSetRequest {
	cacheId: string;
	cacheName: string;
	organizationId: string;
	key: string;
	/** Text, but the runtime passes on what the worker gave. */
	value?: unknown;
	ttl?: number | null;
}

interface CacheDeleteRequest {
	cacheId: string;
	cacheName: string;
	organizationId: string;
	key: string;
}

function makeRedisKey(
	organizationId: string,
	cacheName: string,
	key: string,
): string {
	return `${organizationId}:${cacheName}:${key}`;
}

const redis = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
});

redis.on("error", (err) =>
	logger.error(
		"Broker cache Redis error",
		err instanceof Error ? err : new Error(String(err)),
	),
);

const store = createCacheStore(redis);

export const startCacheSweeper = store.startSweeper;

export const cacheRoutes = new Hono();

cacheRoutes.post("/get", async (c) => {
	try {
		const req: CacheGetRequest = await c.req.json();
		const redisKey = makeRedisKey(req.organizationId, req.cacheName, req.key);
		const value = await redis.get(redisKey);
		return c.json({ success: true, value: value ?? null });
	} catch (error) {
		logger.error("Cache get failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

cacheRoutes.post("/set", async (c) => {
	try {
		const req: CacheSetRequest = await c.req.json();
		const redisKey = makeRedisKey(req.organizationId, req.cacheName, req.key);
		const stored = await store.set(
			req.organizationId,
			redisKey,
			String(req.value ?? ""),
			req.ttl && req.ttl > 0 ? req.ttl : undefined,
		);
		if (!stored) {
			return c.json(
				{
					success: false,
					error: "The value is larger than the organization's cache limit",
				},
				413,
			);
		}
		return c.json({ success: true });
	} catch (error) {
		logger.error("Cache set failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

cacheRoutes.post("/delete", async (c) => {
	try {
		const req: CacheDeleteRequest = await c.req.json();
		const redisKey = makeRedisKey(req.organizationId, req.cacheName, req.key);
		await store.delete(req.organizationId, redisKey);
		return c.json({ success: true });
	} catch (error) {
		logger.error("Cache delete failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});
