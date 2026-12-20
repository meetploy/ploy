// Removes every Next.js ISR key, accounting keys included, from the cache's
// own logical database: the cleanup for a code rollback or a full reset. It
// walks the keyspace with SCAN and deletes in batches with UNLINK (freed in
// the background), so it never blocks Redis the way KEYS or FLUSHDB on a
// shared instance would. It refuses DB 0 (the platform's streams and queues)
// and only ever deletes keys starting with `isr:`.

import { setTimeout as sleep } from "node:timers/promises";

import { nextjsCacheConfigError } from "./routes/nextjs-cache-scripts.js";

import type { Redis } from "ioredis";

/** Every ISR key starts with this; nothing else is touched. */
export const NEXTJS_CACHE_KEY_PREFIX = "isr:";

export interface NextjsCachePurgeOptions {
	/** Count only; delete nothing. */
	dryRun: boolean;
	/** SCAN COUNT hint and UNLINK batch size. */
	batchSize?: number;
	/** Pause between batches, to spread the load. */
	pauseMs?: number;
}

export interface NextjsCachePurgeResult {
	db: number;
	dryRun: boolean;
	/** ISR keys found. */
	matched: number;
	/** ISR keys deleted (0 in a dry run). */
	unlinked: number;
}

export async function purgeNextjsCacheKeys(
	redis: Pick<Redis, "scan" | "unlink" | "options">,
	options: NextjsCachePurgeOptions,
): Promise<NextjsCachePurgeResult> {
	const db = redis.options.db ?? 0;
	const configError = nextjsCacheConfigError({ redisDb: db });
	if (configError) {
		throw new Error(`Refusing to purge: ${configError}`);
	}
	const batchSize = options.batchSize ?? 500;
	const result: NextjsCachePurgeResult = {
		db,
		dryRun: options.dryRun,
		matched: 0,
		unlinked: 0,
	};
	let cursor = "0";
	do {
		const [next, keys] = await redis.scan(
			cursor,
			"MATCH",
			`${NEXTJS_CACHE_KEY_PREFIX}*`,
			"COUNT",
			batchSize,
		);
		cursor = next;
		const isrKeys = keys.filter((key) =>
			key.startsWith(NEXTJS_CACHE_KEY_PREFIX),
		);
		result.matched += isrKeys.length;
		for (
			let start = 0;
			!options.dryRun && start < isrKeys.length;
			start += batchSize
		) {
			result.unlinked += await redis.unlink(
				...isrKeys.slice(start, start + batchSize),
			);
		}
		if (options.pauseMs && cursor !== "0") {
			await sleep(options.pauseMs);
		}
	} while (cursor !== "0");
	return result;
}
