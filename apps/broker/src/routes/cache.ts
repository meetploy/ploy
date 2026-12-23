import { Hono } from "hono";
import { Redis } from "ioredis";

import { logger } from "@meetploy/logger";

import { createRedisMemoryGuard } from "./nextjs-cache-guards.js";
import { resolveNextjsCacheLimits } from "./nextjs-cache-scripts.js";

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
	value: string;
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

const memory = createRedisMemoryGuard(redis, {
	memorySampleMs: 1000,
	maxUsedMemoryRatio: resolveNextjsCacheLimits(process.env).maxUsedMemoryRatio,
});

/**
 * True while Redis, which also holds streams and queues, is nearly full.
 * Without a memory sample the write goes ahead, as it does for the ISR cache.
 */
async function writesRefused(): Promise<boolean> {
	try {
		return await memory.writesRefused();
	} catch {
		return false;
	}
}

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
		if (await writesRefused()) {
			return c.json({ success: false, error: "Cache memory is full" }, 503);
		}
		if (req.ttl && req.ttl > 0) {
			await redis.setex(redisKey, req.ttl, req.value);
		} else {
			await redis.set(redisKey, req.value);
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
		await redis.del(redisKey);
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
