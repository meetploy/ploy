import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

interface UpdateDoc {
	$set?: Record<string, unknown>;
	$unset?: Record<string, unknown>;
	$inc?: Record<string, number>;
	$push?: Record<string, unknown>;
	$pop?: Record<string, 1 | -1>;
}

interface StateEntryRow {
	value: string;
	metadata: string | null;
	expiration: number | null;
	encoding: string;
}

function getNowInSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

function escapeLikePattern(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("%", "\\%")
		.replaceAll("_", "\\_");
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
		const now = getNowInSeconds();

		const row = db
			.prepare(
				`SELECT value, metadata, expiration, encoding
				 FROM state_entries
				 WHERE state_name = ?
				   AND key = ?
				   AND (expiration IS NULL OR expiration > ?)`,
			)
			.get(stateName, key, now) as StateEntryRow | undefined;

		return c.json({
			value: row?.value ?? null,
			metadata: row?.metadata ? JSON.parse(row.metadata) : null,
			expiration: row?.expiration ?? null,
			encoding: row?.encoding ?? "text",
		});
	};

	const setHandler = async (c: Context) => {
		const body: {
			stateName: string;
			key: string;
			value: string;
			metadata?: unknown;
			expiration?: number | null;
			encoding?: string;
		} = await c.req.json();
		const { stateName, key, value, metadata, expiration, encoding } = body;

		db.prepare(
			`INSERT OR REPLACE INTO state_entries
			 (state_name, key, value, metadata, expiration, encoding)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		).run(
			stateName,
			key,
			value,
			metadata === undefined ? null : JSON.stringify(metadata),
			expiration ?? null,
			encoding ?? "text",
		);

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
		const now = getNowInSeconds();

		db.prepare(
			`UPDATE state_entries
			 SET value = ${expr}, encoding = 'text'
			 WHERE state_name = ?
			   AND key = ?
			   AND (expiration IS NULL OR expiration > ?)`,
		).run(...params, stateName, key, now);

		return c.json({ success: true });
	};

	const listHandler = async (c: Context) => {
		const body: {
			stateName: string;
			prefix?: string;
			limit?: number;
			cursor?: string;
		} = await c.req.json();
		const { stateName, prefix = "", limit = 1000, cursor } = body;
		const now = getNowInSeconds();
		const safeLimit = Math.max(1, Math.min(limit, 1000));
		const escapedPrefix = `${escapeLikePattern(prefix)}%`;

		const rows = db
			.prepare(
				`SELECT key, metadata, expiration
				 FROM state_entries
				 WHERE state_name = ?
				   AND key LIKE ? ESCAPE '\\'
				   AND (? IS NULL OR key > ?)
				   AND (expiration IS NULL OR expiration > ?)
				 ORDER BY key ASC
				 LIMIT ?`,
			)
			.all(
				stateName,
				escapedPrefix,
				cursor ?? null,
				cursor ?? null,
				now,
				safeLimit + 1,
			) as Array<{
			key: string;
			metadata: string | null;
			expiration: number | null;
		}>;

		const hasMore = rows.length > safeLimit;
		const visibleRows = hasMore ? rows.slice(0, safeLimit) : rows;

		const response = {
			keys: visibleRows.map((row) => ({
				name: row.key,
				expiration: row.expiration ?? undefined,
				metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
			})),
			list_complete: !hasMore,
		};

		const nextCursor = hasMore ? visibleRows.at(-1)?.key : undefined;
		return c.json(nextCursor ? { ...response, cursor: nextCursor } : response);
	};

	const getWithMetadataHandler = async (c: Context) => {
		const body: { stateName: string; key: string } = await c.req.json();
		const { stateName, key } = body;
		const now = getNowInSeconds();

		const row = db
			.prepare(
				`SELECT value, metadata, expiration, encoding
				 FROM state_entries
				 WHERE state_name = ?
				   AND key = ?
				   AND (expiration IS NULL OR expiration > ?)`,
			)
			.get(stateName, key, now) as StateEntryRow | undefined;

		return c.json({
			value: row?.value ?? null,
			metadata: row?.metadata ? JSON.parse(row.metadata) : null,
			expiration: row?.expiration ?? null,
			encoding: row?.encoding ?? "text",
		});
	};

	return {
		getHandler,
		setHandler,
		deleteHandler,
		updateHandler,
		listHandler,
		getWithMetadataHandler,
	};
}
