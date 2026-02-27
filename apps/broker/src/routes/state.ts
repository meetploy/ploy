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

const KV_TABLE_INIT = `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

const D1_SERVICE_URL =
	process.env.DB_URL ?? process.env.D1_SERVICE_URL ?? "http://localhost:4004";

async function ensureKVTable(stateId: string): Promise<void> {
	const response = await fetch(`${D1_SERVICE_URL}/`, {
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

async function d1Query(
	stateId: string,
	organizationId: string,
	query: string,
	params: unknown[],
): Promise<{
	results: unknown[];
	success: boolean;
	meta: { rows_read: number; rows_written: number };
}> {
	const response = await fetch(`${D1_SERVICE_URL}/`, {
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
		throw new Error(`D1 query failed: ${errorText}`);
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
			const result = await d1Query(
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
			await d1Query(
				req.stateId,
				req.organizationId,
				"INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
				[req.key, req.value],
			);
		} catch (error) {
			if (!isTableMissingError(error)) throw error;
			await ensureKVTable(req.stateId);
			await d1Query(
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
			await d1Query(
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
