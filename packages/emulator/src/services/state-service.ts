import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

interface UpdateDoc {
	$set?: Record<string, unknown>;
	$unset?: Record<string, unknown>;
	$inc?: Record<string, number>;
	$push?: Record<string, unknown>;
	$pop?: Record<string, 1 | -1>;
}

/**
 * Convert a dot-notation field path to a SQLite JSON path.
 * e.g. "name" → "$.name", "queue.0.text" → "$.queue[0].text"
 */
function fieldToJsonPath(field: string): string {
	const segments = field.split(".");
	let path = "$";
	for (const seg of segments) {
		if (/^\d+$/.test(seg)) {
			path += `[${seg}]`;
		} else {
			path += `.${seg}`;
		}
	}
	return path;
}

/**
 * Build a SQL expression that applies MongoDB-style update operators.
 * Each operator wraps the previous expression, starting from the `value` column.
 * Returns the SQL expression string and the bound parameters.
 */
function buildUpdateExpression(doc: UpdateDoc): {
	sql: string;
	params: unknown[];
} {
	let expr = "value";
	const params: unknown[] = [];

	// $set: json_set for each field
	if (doc.$set) {
		for (const [field, val] of Object.entries(doc.$set)) {
			expr = `json_set(${expr}, ?, json(?))`;
			params.push(fieldToJsonPath(field), JSON.stringify(val));
		}
	}

	// $unset: json_remove for each field
	if (doc.$unset) {
		for (const field of Object.keys(doc.$unset)) {
			expr = `json_remove(${expr}, ?)`;
			params.push(fieldToJsonPath(field));
		}
	}

	// $inc: read original value, add amount, write back
	if (doc.$inc) {
		for (const [field, amount] of Object.entries(doc.$inc)) {
			const path = fieldToJsonPath(field);
			expr = `json_set(${expr}, ?, COALESCE(json_extract(value, ?), 0) + ?)`;
			params.push(path, path, amount);
		}
	}

	// $push: json_insert with [#] to append
	if (doc.$push) {
		for (const [field, val] of Object.entries(doc.$push)) {
			expr = `json_insert(${expr}, ? || '[#]', json(?))`;
			params.push(fieldToJsonPath(field), JSON.stringify(val));
		}
	}

	// $pop: remove first (-1) or last (1) element from array
	if (doc.$pop) {
		for (const [field, direction] of Object.entries(doc.$pop)) {
			const path = fieldToJsonPath(field);
			if (direction === -1) {
				expr = `json_remove(${expr}, ? || '[0]')`;
				params.push(path);
			} else {
				// Remove last: compute length from original value
				expr = `json_remove(${expr}, ? || '[' || CAST(json_array_length(json_extract(value, ?)) - 1 AS TEXT) || ']')`;
				params.push(path, path);
			}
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
			update: UpdateDoc;
		} = await c.req.json();
		const { stateName, key, update } = body;

		if (!update || Object.keys(update).length === 0) {
			return c.json({ success: true });
		}

		const { sql: expr, params } = buildUpdateExpression(update);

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
