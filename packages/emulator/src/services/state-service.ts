import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

interface UpdateOperation {
	op: "set" | "remove" | "append";
	path: string;
	value?: unknown;
}

/**
 * Build a SQL expression that applies a sequence of JSON update operations.
 * Each operation wraps the previous expression, starting from the `value` column.
 * Returns the SQL expression string and the bound parameters.
 */
function buildUpdateExpression(operations: UpdateOperation[]): {
	sql: string;
	params: unknown[];
} {
	let expr = "value";
	const params: unknown[] = [];

	for (const op of operations) {
		switch (op.op) {
			case "set":
				expr = `json_set(${expr}, ?, json(?))`;
				params.push(op.path, JSON.stringify(op.value));
				break;

			case "remove":
				expr = `json_remove(${expr}, ?)`;
				params.push(op.path);
				break;

			case "append":
				// json_insert with [#] appends to end of array at the given path
				expr = `json_insert(${expr}, ? || '[#]', json(?))`;
				params.push(op.path, JSON.stringify(op.value));
				break;
		}
	}

	return { sql: expr, params };
}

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

	const updateHandler = async (c: Context) => {
		const body: {
			stateName: string;
			key: string;
			operations: UpdateOperation[];
		} = await c.req.json();
		const { stateName, key, operations } = body;

		if (!operations || operations.length === 0) {
			return c.json({ success: true });
		}

		const { sql: expr, params } = buildUpdateExpression(operations);

		db.prepare(
			`UPDATE state_entries SET value = ${expr} WHERE state_name = ? AND key = ?`,
		).run(...params, stateName, key);

		return c.json({ success: true });
	};

	return {
		getHandler,
		setHandler,
		deleteHandler,
		updateHandler,
	};
}
