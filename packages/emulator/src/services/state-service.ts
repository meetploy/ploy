import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export function createStateHandlers(db: SqliteDatabase) {
	const getHandler = async (c: Context) => {
		const body: { stateName: string; key: string } = await c.req.json();
		const { stateName, key } = body;

		const row = db
			.prepare(
				`SELECT value FROM state_entries WHERE state_name = ? AND key = ?`,
			)
			.get(stateName, key) as { value: string } | undefined;

		return c.json({ value: row?.value ?? null });
	};

	const setHandler = async (c: Context) => {
		const body: {
			stateName: string;
			key: string;
			value: string;
		} = await c.req.json();
		const { stateName, key, value } = body;

		db.prepare(
			`INSERT OR REPLACE INTO state_entries (state_name, key, value) VALUES (?, ?, ?)`,
		).run(stateName, key, value);

		return c.json({ success: true });
	};

	const deleteHandler = async (c: Context) => {
		const body: { stateName: string; key: string } = await c.req.json();
		const { stateName, key } = body;

		db.prepare(
			`DELETE FROM state_entries WHERE state_name = ? AND key = ?`,
		).run(stateName, key);

		return c.json({ success: true });
	};

	return {
		getHandler,
		setHandler,
		deleteHandler,
	};
}
