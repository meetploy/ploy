import crypto from "crypto";

import { HTTPException } from "hono/http-exception";

import { logger } from "@meetploy/logger";
import { ExpiringMemoryCache } from "@meetploy/shared";

import { redisClient } from "./redis.js";

export function generateCacheKey(payload: Record<string, any>): string {
	return crypto
		.createHash("sha256")
		.update(JSON.stringify(payload))
		.digest("hex");
}

export async function setCache(
	key: string,
	value: any,
	expirationSeconds: number,
): Promise<void> {
	if (process.env.NODE_ENV === "test") {
		// temp disable caching in test mode
		return;
	}

	try {
		await redisClient.set(key, JSON.stringify(value), "EX", expirationSeconds);
	} catch (error) {
		logger.error("Error setting cache:", error as Error);
	}
}

export async function getCache(key: string): Promise<unknown> {
	try {
		const cachedValue = await redisClient.get(key);
		if (!cachedValue) {
			return null;
		}
		return JSON.parse(cachedValue) as unknown;
	} catch (error) {
		logger.error("Error getting cache:", error as Error);
		return null;
	}
}

// Streaming cache data structure
interface StreamingCacheChunk {
	data: string;
	eventId: number;
	event?: string;
	timestamp: number;
}

interface StreamingCacheData {
	chunks: StreamingCacheChunk[];
	metadata: {
		model: string;
		provider: string;
		finishReason: string | null;
		totalChunks: number;
		duration: number;
		completed: boolean;
	};
}

export function generateStreamingCacheKey(
	payload: Record<string, any>,
): string {
	return `stream:${generateCacheKey(payload)}`;
}

export async function setStreamingCache(
	key: string,
	data: StreamingCacheData,
	expirationSeconds: number,
): Promise<void> {
	if (process.env.NODE_ENV === "test") {
		// temp disable caching in test mode
		return;
	}

	try {
		await redisClient.set(key, JSON.stringify(data), "EX", expirationSeconds);
	} catch (error) {
		logger.error("Error setting streaming cache:", error as Error);
	}
}

export async function getStreamingCache(
	key: string,
): Promise<StreamingCacheData | null> {
	try {
		const cachedValue = await redisClient.get(key);
		if (!cachedValue) {
			return null;
		}
		return JSON.parse(cachedValue) as StreamingCacheData;
	} catch (error) {
		logger.error("Error getting streaming cache:", error as Error);
		return null;
	}
}

interface SWRCacheEntry<T> {
	data: T;
	cachedAt: number;
}

const inflightLoads = new Map<string, Promise<unknown>>();
const inflightRefreshes = new Map<string, Promise<void>>();
const localSWRCache = new ExpiringMemoryCache<SWRCacheEntry<unknown>>();

/** Call after stopping new requests and draining caches that call getSWRCache. */
export async function drainSWRCache(): Promise<void> {
	while (inflightRefreshes.size > 0 || inflightLoads.size > 0) {
		await Promise.allSettled([
			...inflightRefreshes.values(),
			...inflightLoads.values(),
		]);
	}
}

interface SWRCacheOptions {
	freshSeconds: number;
	staleSeconds: number;
	staleIfErrorSeconds?: number;
}

function getEntryMaxAgeSeconds(options: SWRCacheOptions): number {
	return (
		options.freshSeconds +
		options.staleSeconds +
		(options.staleIfErrorSeconds ?? 0)
	);
}

function getLocalSWRCache<T>(key: string): SWRCacheEntry<T> | null {
	return (localSWRCache.get(key) as SWRCacheEntry<T> | null) ?? null;
}

async function getSWRCacheEntry<T>(
	key: string,
	maxAgeSeconds: number,
): Promise<SWRCacheEntry<T> | null> {
	try {
		const cachedValue = await redisClient.get(key);
		if (cachedValue) {
			const entry = JSON.parse(cachedValue) as SWRCacheEntry<T>;
			localSWRCache.set(key, entry, maxAgeSeconds * 1000);
			return entry;
		}
	} catch (error) {
		logger.warn("Error getting SWR cache from Redis, falling back to memory", {
			key,
			error,
		});
	}

	return getLocalSWRCache<T>(key);
}

export async function getSWRCache<T>(
	key: string,
	factory: () => Promise<T>,
	options: SWRCacheOptions,
): Promise<T> {
	if (process.env.NODE_ENV === "test") {
		return await factory();
	}

	const maxAgeSeconds = getEntryMaxAgeSeconds(options);
	const cachedEntry = await getSWRCacheEntry<T>(key, maxAgeSeconds);

	if (cachedEntry) {
		const entry = cachedEntry;
		const age = (Date.now() - entry.cachedAt) / 1000;

		if (age < options.freshSeconds) {
			return entry.data;
		}

		if (age < options.freshSeconds + options.staleSeconds) {
			if (!inflightRefreshes.has(key)) {
				const refreshPromise = refreshSWRCache(key, factory, maxAgeSeconds);
				inflightRefreshes.set(key, refreshPromise);
			}
			return entry.data;
		}

		try {
			const freshData = await getOrCreateInflight(key, factory, maxAgeSeconds);
			return freshData;
		} catch (error) {
			if (age < maxAgeSeconds) {
				logger.warn("Serving stale SWR cache entry after refresh failure", {
					key,
					error,
				});
				return entry.data;
			}
			throw error;
		}
	}

	return await getOrCreateInflight(key, factory, maxAgeSeconds);
}

/**
 * Drop a SWR entry so the next read re-runs the factory.
 *
 * Removes the shared Redis entry and this process's local mirror. Other
 * processes that already hold a local mirror keep serving it until it falls out
 * of their fresh+stale window, so this shortens propagation rather than making
 * it instant.
 */
export async function invalidateSWRCache(key: string): Promise<void> {
	localSWRCache.delete(key);

	try {
		await redisClient.del(key);
	} catch (error) {
		logger.warn("Error invalidating SWR cache", { key, error });
	}
}

async function setSWRCache(
	key: string,
	data: unknown,
	expirationSeconds: number,
): Promise<void> {
	const entry: SWRCacheEntry<unknown> = {
		data,
		cachedAt: Date.now(),
	};
	localSWRCache.set(key, entry, expirationSeconds * 1000);

	try {
		await redisClient.set(key, JSON.stringify(entry), "EX", expirationSeconds);
	} catch (error) {
		logger.error("Error setting SWR cache:", error as Error);
	}
}

async function getOrCreateInflight<T>(
	key: string,
	factory: () => Promise<T>,
	expirationSeconds: number,
): Promise<T> {
	if (inflightLoads.has(key)) {
		return (await inflightLoads.get(key)) as T;
	}

	const promise = (async () => {
		const freshData = await factory();
		await setSWRCache(key, freshData, expirationSeconds);
		return freshData;
	})();
	inflightLoads.set(key, promise);

	try {
		return await promise;
	} finally {
		inflightLoads.delete(key);
	}
}

async function refreshSWRCache<T>(
	key: string,
	factory: () => Promise<T>,
	expirationSeconds: number,
): Promise<void> {
	try {
		const freshData = await factory();
		await setSWRCache(key, freshData, expirationSeconds);
	} catch (error) {
		if (error instanceof HTTPException && error.status === 404) {
			return;
		}
		logger.error("Error refreshing SWR cache:", error as Error);
	} finally {
		inflightRefreshes.delete(key);
	}
}
