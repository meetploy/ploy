import { Hono } from "hono";

import { logger } from "@meetploy/logger";

interface StateGetRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
}

interface StateSetRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
	value: string;
}

interface StateDeleteRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
}

interface UpdateDoc {
	$set?: Record<string, unknown>;
	$unset?: Record<string, unknown>;
	$inc?: Record<string, number>;
	$push?: Record<string, unknown>;
	$pop?: Record<string, 1 | -1>;
}

interface StateUpdateRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
	update: UpdateDoc;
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
 */
function buildUpdateExpression(doc: UpdateDoc): {
	sql: string;
	params: unknown[];
} {
	let expr = "value";
	const params: unknown[] = [];

	if (doc.$set) {
		for (const [field, val] of Object.entries(doc.$set)) {
			expr = `json_set(${expr}, ?, json(?))`;
			params.push(fieldToJsonPath(field), JSON.stringify(val));
		}
	}

	if (doc.$unset) {
		for (const field of Object.keys(doc.$unset)) {
			expr = `json_remove(${expr}, ?)`;
			params.push(fieldToJsonPath(field));
		}
	}

	if (doc.$inc) {
		for (const [field, amount] of Object.entries(doc.$inc)) {
			const path = fieldToJsonPath(field);
			expr = `json_set(${expr}, ?, COALESCE(json_extract(value, ?), 0) + ?)`;
			params.push(path, path, amount);
		}
	}

	if (doc.$push) {
		for (const [field, val] of Object.entries(doc.$push)) {
			expr = `json_insert(${expr}, ? || '[#]', json(?))`;
			params.push(fieldToJsonPath(field), JSON.stringify(val));
		}
	}

	if (doc.$pop) {
		for (const [field, direction] of Object.entries(doc.$pop)) {
			const path = fieldToJsonPath(field);
			if (direction === -1) {
				expr = `json_remove(${expr}, ? || '[0]')`;
				params.push(path);
			} else {
				expr = `json_remove(${expr}, ? || '[' || CAST(json_array_length(json_extract(value, ?)) - 1 AS TEXT) || ']')`;
				params.push(path, path);
			}
		}
	}

	return { sql: expr, params };
}

const KV_TABLE_INIT = `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

const DB_URL = process.env.DB_URL ?? "http://localhost:4004";

async function ensureKVTable(stateId: string): Promise<void> {
	const response = await fetch(`${DB_URL}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId: stateId,
			method: "exec",
			query: KV_TABLE_INIT,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`Failed to initialize state KV table: ${errorText}`);
	}
}

function isTableMissingError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error);
	return msg.includes("no such table: kv");
}

async function dbQuery(
	stateId: string,
	organizationId: string,
	query: string,
	params: unknown[],
): Promise<{
	results: unknown[];
	success: boolean;
	meta: { rows_read: number; rows_written: number };
}> {
	const response = await fetch(`${DB_URL}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId: stateId,
			organizationId,
			method: "prepare",
			query,
			params,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`DB query failed: ${errorText}`);
	}

	return (await response.json()) as {
		results: unknown[];
		success: boolean;
		meta: { rows_read: number; rows_written: number };
	};
}

export const stateRoutes = new Hono();

stateRoutes.post("/get", async (c) => {
	try {
		const req: StateGetRequest = await c.req.json();

		try {
			const result = await dbQuery(
				req.stateId,
				req.organizationId,
				"SELECT value FROM kv WHERE key = ?",
				[req.key],
			);
			const row = result.results[0] as { value: string } | undefined;
			return c.json({ success: true, value: row?.value ?? null });
		} catch (error) {
			if (!isTableMissingError(error)) throw error;
			await ensureKVTable(req.stateId);
			return c.json({ success: true, value: null });
		}
	} catch (error) {
		logger.error("State get failed", {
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

stateRoutes.post("/set", async (c) => {
	try {
		const req: StateSetRequest = await c.req.json();

		try {
			await dbQuery(
				req.stateId,
				req.organizationId,
				"INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
				[req.key, req.value],
			);
		} catch (error) {
			if (!isTableMissingError(error)) throw error;
			await ensureKVTable(req.stateId);
			await dbQuery(
				req.stateId,
				req.organizationId,
				"INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
				[req.key, req.value],
			);
		}

		return c.json({ success: true });
	} catch (error) {
		logger.error("State set failed", {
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

stateRoutes.post("/delete", async (c) => {
	try {
		const req: StateDeleteRequest = await c.req.json();

		try {
			await dbQuery(
				req.stateId,
				req.organizationId,
				"DELETE FROM kv WHERE key = ?",
				[req.key],
			);
		} catch (error) {
			if (!isTableMissingError(error)) throw error;
			await ensureKVTable(req.stateId);
			// Table was just created, nothing to delete
		}

		return c.json({ success: true });
	} catch (error) {
		logger.error("State delete failed", {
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

stateRoutes.post("/update", async (c) => {
	try {
		const req: StateUpdateRequest = await c.req.json();

		if (!req.update || Object.keys(req.update).length === 0) {
			return c.json({ success: true });
		}

		const { sql: expr, params } = buildUpdateExpression(req.update);

		try {
			await dbQuery(
				req.stateId,
				req.organizationId,
				`UPDATE kv SET value = ${expr} WHERE key = ?`,
				[...params, req.key],
			);
		} catch (error) {
			if (!isTableMissingError(error)) throw error;
			await ensureKVTable(req.stateId);
			// Table was just created, nothing to update
		}

		return c.json({ success: true });
	} catch (error) {
		logger.error("State update failed", {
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
