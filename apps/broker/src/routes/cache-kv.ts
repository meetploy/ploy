import { Redis } from "ioredis";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";

// KV wire protocol routes for native workerd KvNamespace bindings.
// Context (organizationId, cacheName) is passed via additional headers
// set on the KvNamespace binding.

const redis = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
});

redis.on("error", (err) =>
	logger.error(
		"Broker cache-kv Redis error",
		err instanceof Error ? err : new Error(String(err)),
	),
);

function makeRedisKey(
	organizationId: string,
	cacheName: string,
	key: string,
): string {
	return `${organizationId}:${cacheName}:${key}`;
}

function getContext(c: { req: { header: (name: string) => string | undefined } }): {
	organizationId: string;
	cacheName: string;
} {
	const organizationId = c.req.header("X-Ploy-Org-Id");
	const cacheName = c.req.header("X-Ploy-Cache-Name");
	if (!organizationId || !cacheName) {
		throw new Error("Missing X-Ploy-Org-Id or X-Ploy-Cache-Name header");
	}
	return { organizationId, cacheName };
}

export const cacheKvRoutes = new Hono();

// GET /:key?urlencoded=true — retrieve a value
cacheKvRoutes.get("/:key", async (c) => {
	try {
		const { organizationId, cacheName } = getContext(c);
		const key = decodeURIComponent(c.req.param("key"));
		const redisKey = makeRedisKey(organizationId, cacheName, key);
		const value = await redis.get(redisKey);
		if (value === null) {
			return c.body(null, 404);
		}
		return c.body(value, 200);
	} catch (error) {
		logger.error("Cache KV get failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.body(
			error instanceof Error ? error.message : String(error),
			500,
		);
	}
});

// PUT /:key?urlencoded=true&expiration_ttl=<seconds> — store a value
cacheKvRoutes.put("/:key", async (c) => {
	try {
		const { organizationId, cacheName } = getContext(c);
		const key = decodeURIComponent(c.req.param("key"));
		const redisKey = makeRedisKey(organizationId, cacheName, key);
		const body = await c.req.text();

		const ttlStr = c.req.query("expiration_ttl");
		const expirationStr = c.req.query("expiration");

		if (ttlStr) {
			const ttl = parseInt(ttlStr, 10);
			await redis.setex(redisKey, ttl, body);
		} else if (expirationStr) {
			const expiration = parseInt(expirationStr, 10);
			const ttl = expiration - Math.floor(Date.now() / 1000);
			if (ttl > 0) {
				await redis.setex(redisKey, ttl, body);
			} else {
				// Already expired
				await redis.del(redisKey);
			}
		} else {
			// No TTL — set without expiration
			await redis.set(redisKey, body);
		}

		return c.body(null, 200);
	} catch (error) {
		logger.error("Cache KV put failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.body(
			error instanceof Error ? error.message : String(error),
			500,
		);
	}
});

// DELETE /:key?urlencoded=true — delete a value
cacheKvRoutes.delete("/:key", async (c) => {
	try {
		const { organizationId, cacheName } = getContext(c);
		const key = decodeURIComponent(c.req.param("key"));
		const redisKey = makeRedisKey(organizationId, cacheName, key);
		await redis.del(redisKey);
		return c.body(null, 200);
	} catch (error) {
		logger.error("Cache KV delete failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.body(
			error instanceof Error ? error.message : String(error),
			500,
		);
	}
});
