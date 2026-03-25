import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";

import { createStateHandlers } from "@/services/state-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

const SCHEMA = `
CREATE TABLE state_entries (
  state_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  metadata TEXT,
  expiration INTEGER,
  encoding TEXT NOT NULL DEFAULT 'text',
  PRIMARY KEY (state_name, key)
);
`;

function createTestApp(db: SqliteDatabase) {
	const handlers = createStateHandlers(db);
	const app = new Hono();
	app.post("/state/get", handlers.getHandler);
	app.post("/state/set", handlers.setHandler);
	app.post("/state/delete", handlers.deleteHandler);
	app.post("/state/update", handlers.updateHandler);
	app.post("/state/list", handlers.listHandler);
	app.post("/state/get-with-metadata", handlers.getWithMetadataHandler);
	return app;
}

function post(app: Hono, path: string, body: unknown) {
	return app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("state service Cloudflare KV compatibility", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);
		app = createTestApp(db);
	});

	test("stores and returns metadata for KV-compatible reads", async () => {
		await post(app, "/state/set", {
			stateName: "kv",
			key: "user:1",
			value: JSON.stringify({ id: 1 }),
			metadata: { version: 2 },
			encoding: "text",
		});

		const response = await post(app, "/state/get-with-metadata", {
			stateName: "kv",
			key: "user:1",
		});
		const body = (await response.json()) as {
			value: string | null;
			metadata: Record<string, unknown> | null;
			encoding: string;
		};

		expect(body.value).toBe('{"id":1}');
		expect(body.metadata).toEqual({ version: 2 });
		expect(body.encoding).toBe("text");
	});

	test("filters expired entries out of get and list", async () => {
		const now = Math.floor(Date.now() / 1000);

		await post(app, "/state/set", {
			stateName: "kv",
			key: "active",
			value: "ok",
			expiration: now + 3600,
		});
		await post(app, "/state/set", {
			stateName: "kv",
			key: "expired",
			value: "gone",
			expiration: now - 10,
		});

		const getResponse = await post(app, "/state/get", {
			stateName: "kv",
			key: "expired",
		});
		const getBody = (await getResponse.json()) as { value: string | null };
		expect(getBody.value).toBeNull();

		const listResponse = await post(app, "/state/list", {
			stateName: "kv",
			limit: 10,
		});
		const listBody = (await listResponse.json()) as {
			keys: Array<{ name: string }>;
			list_complete: boolean;
		};

		expect(listBody.keys).toEqual([
			expect.objectContaining({ name: "active", expiration: now + 3600 }),
		]);
		expect(listBody.list_complete).toBe(true);
	});

	test("supports Cloudflare-style list cursors", async () => {
		for (const key of ["alpha", "beta", "gamma"]) {
			await post(app, "/state/set", {
				stateName: "kv",
				key,
				value: key,
			});
		}

		const firstResponse = await post(app, "/state/list", {
			stateName: "kv",
			limit: 2,
		});
		const firstBody = (await firstResponse.json()) as {
			keys: Array<{ name: string }>;
			list_complete: boolean;
			cursor?: string;
		};

		expect(firstBody.keys.map((key) => key.name)).toEqual(["alpha", "beta"]);
		expect(firstBody.list_complete).toBe(false);
		expect(firstBody.cursor).toBe("beta");

		const secondResponse = await post(app, "/state/list", {
			stateName: "kv",
			limit: 2,
			cursor: firstBody.cursor,
		});
		const secondBody = (await secondResponse.json()) as {
			keys: Array<{ name: string }>;
			list_complete: boolean;
		};

		expect(secondBody.keys.map((key) => key.name)).toEqual(["gamma"]);
		expect(secondBody.list_complete).toBe(true);
		expect("cursor" in secondBody).toBe(false);
	});

	test("treats prefix literally instead of as a LIKE wildcard pattern", async () => {
		for (const key of ["user_1%a", "userX1Za", "user_1%b"]) {
			await post(app, "/state/set", {
				stateName: "kv",
				key,
				value: key,
			});
		}

		const response = await post(app, "/state/list", {
			stateName: "kv",
			prefix: "user_1%",
		});
		const body = (await response.json()) as {
			keys: Array<{ name: string }>;
		};

		expect(body.keys.map((key) => key.name)).toEqual(["user_1%a", "user_1%b"]);
	});
});
