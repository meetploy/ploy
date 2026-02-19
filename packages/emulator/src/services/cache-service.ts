import type Database from "better-sqlite3";
import type { Context } from "hono";

export function createCacheHandlers(db: Database.Database) {
	const getHandler = async (c: Context) => {
		const body = await c.req.json();
		const { cacheName, key } = body as { cacheName: string; key: string };

		const now = Math.floor(Date.now() / 1000);
		const row = db
			.prepare(
				`SELECT value FROM cache_entries WHERE cache_name = ? AND key = ? AND expires_at > ?`,
			)
			.get(cacheName, key, now) as { value: string } | undefined;

		return c.json({ value: row?.value ?? null });
	};

	const setHandler = async (c: Context) => {
		const body = await c.req.json();
		const { cacheName, key, value, ttl } = body as {
			cacheName: string;
			key: string;
			value: string;
			ttl: number;
		};

		const now = Math.floor(Date.now() / 1000);
		const expiresAt = now + ttl;

		db.prepare(
			`INSERT OR REPLACE INTO cache_entries (cache_name, key, value, expires_at) VALUES (?, ?, ?, ?)`,
		).run(cacheName, key, value, expiresAt);

		return c.json({ success: true });
	};

	const deleteHandler = async (c: Context) => {
		const body = await c.req.json();
		const { cacheName, key } = body as { cacheName: string; key: string };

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
