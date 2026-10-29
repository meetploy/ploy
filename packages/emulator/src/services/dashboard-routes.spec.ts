import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

import { createDashboardRoutes } from "./dashboard-routes.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflow_executions (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  input TEXT,
  output TEXT,
  error TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  dispatched_at INTEGER,
  resume_at INTEGER,
  dispatch_url TEXT
);

CREATE TABLE IF NOT EXISTS workflow_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  output TEXT,
  error TEXT,
  duration_ms INTEGER,
  attempt INTEGER,
  max_retries INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  FOREIGN KEY (execution_id) REFERENCES workflow_executions(id)
);
`;

describe("dashboard workflow detail route", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);

		app = new Hono();
		createDashboardRoutes(
			app,
			{
				emulatorDb: db,
				getDatabase: () => db,
				close: () => {},
			},
			{
				workflow: {
					ORDER_FLOW: "order_processing",
				},
			},
		);
	});

	afterEach(() => {
		db.close();
	});

	test("returns workflow details with step input, output, and retry metadata", async () => {
		const executionId = randomUUID();
		const now = Math.floor(Date.now() / 1000);

		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, output, started_at, completed_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			executionId,
			"order_processing",
			"completed",
			JSON.stringify({ orderId: "docs-demo-42" }),
			JSON.stringify({ trackingNumber: "TRACK_docs-demo-42" }),
			now,
			now + 1,
			now,
		);

		db.prepare(
			`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, output, duration_ms, attempt, max_retries, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			executionId,
			"validate_order",
			0,
			"completed",
			JSON.stringify({
				__ployStepIo: true,
				input: { orderId: "docs-demo-42" },
				output: { valid: true },
				retryAttempts: [
					{
						attempt: 1,
						errorMessage: "Temporary inventory lookup failure",
						durationMs: 15,
					},
				],
			}),
			25,
			2,
			3,
			now,
		);

		const response = await app.request(
			`/api/workflow/ORDER_FLOW/executions/${executionId}`,
		);
		expect(response.status).toBe(200);

		const body = (await response.json()) as {
			execution: {
				input: unknown;
				output: unknown;
			};
			steps: Array<{
				input: unknown;
				output: unknown;
				attempt: number | null;
				maxRetries: number | null;
				retryAttempts: Array<{
					attempt: number;
					errorMessage: string;
					durationMs?: number | null;
				}>;
			}>;
		};

		expect(body.execution.input).toEqual({ orderId: "docs-demo-42" });
		expect(body.execution.output).toEqual({
			trackingNumber: "TRACK_docs-demo-42",
		});
		expect(body.steps).toHaveLength(1);
		expect(body.steps[0]?.input).toEqual({ orderId: "docs-demo-42" });
		expect(body.steps[0]?.output).toEqual({ valid: true });
		expect(body.steps[0]?.attempt).toBe(2);
		expect(body.steps[0]?.maxRetries).toBe(3);
		expect(body.steps[0]?.retryAttempts).toEqual([
			{
				attempt: 1,
				errorMessage: "Temporary inventory lookup failure",
				durationMs: 15,
			},
		]);
	});
});

const CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS cache_entries (
  cache_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (cache_name, key)
);
`;

describe("dashboard cache entries route", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(CACHE_SCHEMA);

		app = new Hono();
		createDashboardRoutes(
			app,
			{
				emulatorDb: db,
				getDatabase: () => db,
				close: () => {},
			},
			{
				cache: {
					CACHE: "default",
				},
			},
		);
	});

	afterEach(() => {
		db.close();
	});

	function insert(key: string, value: string, expiresAt: number): void {
		db.prepare(
			`INSERT INTO cache_entries (cache_name, key, value, expires_at) VALUES (?, ?, ?, ?)`,
		).run("default", key, value, expiresAt);
	}

	test("lists live entries, maps expiry, and excludes expired keys", async () => {
		const now = Math.floor(Date.now() / 1000);
		insert("alpha", "a", 0); // never expires
		insert("beta", "b", now + 3600); // future expiry
		insert("gamma", "g", now - 10); // already expired

		const response = await app.request("/api/cache/CACHE/entries");
		expect(response.status).toBe(200);

		const body = (await response.json()) as {
			entries: Array<{ key: string; value: string; expiresAt: number | null }>;
			hasMore: boolean;
		};

		expect(body.entries.map((e) => e.key)).toEqual(["alpha", "beta"]);
		expect(body.entries[0]?.expiresAt).toBeNull();
		expect(body.entries[1]?.expiresAt).toBe(now + 3600);
		expect(body.hasMore).toBe(false);
	});

	test("filters by search and reports 404 for unknown bindings", async () => {
		const now = Math.floor(Date.now() / 1000);
		insert("user:1", "a", 0);
		insert("user:2", "b", now + 60);
		insert("session:1", "c", 0);

		const filtered = await app.request("/api/cache/CACHE/entries?search=user");
		const filteredBody = (await filtered.json()) as {
			entries: Array<{ key: string }>;
		};
		expect(filteredBody.entries.map((e) => e.key)).toEqual([
			"user:1",
			"user:2",
		]);

		const missing = await app.request("/api/cache/UNKNOWN/entries");
		expect(missing.status).toBe(404);
	});

	test("paginates with limit and hasMore", async () => {
		for (let i = 0; i < 5; i++) {
			insert(`k${i}`, `v${i}`, 0);
		}

		const page = await app.request("/api/cache/CACHE/entries?limit=2&offset=0");
		const body = (await page.json()) as {
			entries: Array<{ key: string }>;
			hasMore: boolean;
		};
		expect(body.entries).toHaveLength(2);
		expect(body.hasMore).toBe(true);
	});
});

const CRON_SCHEMA = `
CREATE TABLE IF NOT EXISTS cron_executions (
  id TEXT PRIMARY KEY,
  cron_name TEXT NOT NULL,
  cron_expression TEXT NOT NULL,
  status TEXT DEFAULT 'running',
  error TEXT,
  duration_ms INTEGER,
  triggered_at INTEGER NOT NULL,
  completed_at INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now'))
);
`;

describe("dashboard cron trigger route", () => {
	let db: SqliteDatabase;

	function buildApp(options: {
		cronWorkerUrl?: string;
		workerUrl?: string;
	}): Hono {
		const app = new Hono();
		createDashboardRoutes(
			app,
			{
				emulatorDb: db,
				getDatabase: () => db,
				close: () => {},
			},
			{ cron: { EVERY_MINUTE: "* * * * *" } },
			options,
		);
		return app;
	}

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(CRON_SCHEMA);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		db.close();
	});

	test("dispatches to the cron worker URL of a Next.js dev server", async () => {
		const requests: { url: string; headers: Record<string, string> }[] = [];
		vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
			requests.push({
				url,
				headers: init.headers as Record<string, string>,
			});
			return Promise.resolve(new Response("ok"));
		});

		const app = buildApp({
			cronWorkerUrl: "http://localhost:3000/ploy-handler",
		});
		const response = await app.request("/api/cron/EVERY_MINUTE/trigger", {
			method: "POST",
		});

		expect(response.status).toBe(200);
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe("http://localhost:3000/ploy-handler");
		expect(requests[0].headers["X-Ploy-Cron-Name"]).toBe("EVERY_MINUTE");

		const execution = db
			.prepare("SELECT status FROM cron_executions")
			.get() as { status: string };
		expect(execution.status).toBe("completed");
	});

	test("reports that no dispatch target is configured", async () => {
		const app = buildApp({});
		const response = await app.request("/api/cron/EVERY_MINUTE/trigger", {
			method: "POST",
		});

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({
			error: "Worker URL not configured; cannot trigger cron",
		});
	});
});

describe("dashboard test email route", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	test("delivers a test email to a Next.js dev server's handler route", async () => {
		const db = openDatabase(":memory:");
		const requests: { url: string; headers: Record<string, string> }[] = [];
		vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
			requests.push({ url, headers: init.headers as Record<string, string> });
			return Promise.resolve(Response.json({ success: true }));
		});
		const app = new Hono();
		createDashboardRoutes(
			app,
			{ emulatorDb: db, getDatabase: () => db, close: () => {} },
			{ email: { receive: ["support@acme.ploy.email"] } },
			{ cronWorkerUrl: "http://localhost:3000/ploy-handler" },
		);

		const response = await app.request("/api/email/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				from: "jane@example.com",
				to: "support@acme.ploy.email",
				subject: "Help",
				text: "Hello",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: 200,
			result: { success: true },
		});
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe("http://localhost:3000/ploy-handler");
		expect(requests[0].headers["X-Ploy-Email-Trigger"]).toBe("true");
		db.close();
	});
});
