import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

interface CacheEntryRow {
	value: string;
}

function getNowInSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/**
 * Local emulator backend for the CACHE binding. Mirrors the Redis-backed broker
 * route but uses the in-process SQLite `cache_entries` table so `ploy dev` works
 * without Redis. An `expires_at` of `0` means the entry never expires.
 */
export function createCacheHandlers(db: SqliteDatabase) {
	const getHandler = async (c: Context) => {
		const body: { cacheName: string; key: string } = await c.req.json();
		const { cacheName, key } = body;
		const now = getNowInSeconds();

		const row = db
			.prepare(
				`SELECT value
				 FROM cache_entries
				 WHERE cache_name = ?
				   AND key = ?
				   AND (expires_at = 0 OR expires_at > ?)`,
			)
			.get(cacheName, key, now) as CacheEntryRow | undefined;

		return c.json({ success: true, value: row?.value ?? null });
	};

	const setHandler = async (c: Context) => {
		const body: {
			cacheName: string;
			key: string;
			value: string;
			ttl?: number | null;
		} = await c.req.json();
		const { cacheName, key, value, ttl } = body;
		const expiresAt = ttl && ttl > 0 ? getNowInSeconds() + ttl : 0;

		db.prepare(
			`INSERT OR REPLACE INTO cache_entries
			 (cache_name, key, value, expires_at)
			 VALUES (?, ?, ?, ?)`,
		).run(cacheName, key, value, expiresAt);

		return c.json({ success: true });
	};

	const deleteHandler = async (c: Context) => {
		const body: { cacheName: string; key: string } = await c.req.json();
		const { cacheName, key } = body;

		db.prepare(
			`DELETE FROM cache_entries WHERE cache_name = ? AND key = ?`,
		).run(cacheName, key);

		return c.json({ success: true });
	};

	return {
		getHandler,
		setHandler,
		deleteHandler,
	};
}
