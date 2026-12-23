import { createServer, type IncomingMessage, type Server } from "node:http";
import { runInNewContext } from "node:vm";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";
import {
	DB_RUNTIME_CODE_PRODUCTION,
	DB_SERVICE_TIMEOUT_MS,
} from "@meetploy/shared";

import { execDatabaseQuery } from "../../builder/src/services/db-service.js";
import { DependencyFailures } from "../../handler/src/dependency-failures.js";

/**
 * The whole path of a DB call against a database that stops answering: the code
 * injected into a customer worker, the handler's binding with its real 10s
 * limit, the DB service over HTTP, and an upstream that behaves per statement.
 */

const { DB_SERVICE_URL, upstream } = vi.hoisted(() => {
	const port = "41517";
	process.env.PORT = port;
	process.env.HOST = "127.0.0.1";
	process.env.QUERY_PLAN_SAMPLE_RATE = "0";
	return {
		DB_SERVICE_URL: `http://127.0.0.1:${port}`,
		upstream: { url: "" },
	};
});

vi.mock("@meetploy/cache", () => ({
	publishDbUsageLogEntry: async () => undefined,
}));
vi.mock("@meetploy/db", () => ({
	StorageMode: { BASIC: "basic", TURSO_CLOUD: "turso-cloud" },
	getStorageMode: () => "turso-cloud",
	ensureDatabasePlacement: async () => undefined,
	getDatabasePlacementWithPrimary: async () => ({
		namespace: "test",
		storageGroupId: "test",
		url: upstream.url,
	}),
	deleteTursoDatabaseStorage: vi.fn(),
	getTursoPitrOldestTimestamp: vi.fn(),
	getTursoReadOnlyGroupAuthToken: vi.fn(),
}));

/** Milliseconds until the n-th request for a statement is answered. */
type Delay = (attempt: number) => number;
const NEVER = Number.POSITIVE_INFINITY;

const delays = new Map<string, Delay>();
const received = new Map<string, number>();
const timers = new Set<NodeJS.Timeout>();

interface PipelineRequest {
	type: string;
	stmt?: { sql: string };
	batch?: { steps: Array<{ stmt: { sql?: string } }> };
}

const OK_RESULT = {
	cols: [{ name: "value", decltype: "INTEGER" }],
	rows: [[{ type: "integer", value: "1" }]],
	affected_row_count: 0,
	last_insert_rowid: null,
};

async function readBody(request: IncomingMessage): Promise<string> {
	let body = "";
	for await (const chunk of request) {
		body += String(chunk);
	}
	return body;
}

function startUpstream(): Server {
	return createServer((request, response) => {
		if (request.url === "/dump") {
			// Starts to answer, then goes silent in the middle of the body.
			response.writeHead(200, { "Content-Type": "application/octet-stream" });
			response.write("SQLite format 3");
			return;
		}
		void readBody(request).then((body) => {
			const { requests } = JSON.parse(body) as { requests: PipelineRequest[] };
			const sql = requests
				.flatMap((entry) => [
					entry.stmt?.sql,
					...(entry.batch?.steps.map((step) => step.stmt.sql) ?? []),
				])
				.join(";");
			const key = [...delays.keys()].find((table) => sql.includes(table)) ?? "";
			const attempt = (received.get(key) ?? 0) + 1;
			received.set(key, attempt);
			const delayMs = delays.get(key)?.(attempt) ?? 0;
			if (delayMs === NEVER) {
				return;
			}
			timers.add(
				setTimeout(() => {
					const results = requests.map(({ type, batch }) => ({
						type: "ok",
						response: {
							type,
							result: batch
								? {
										step_results: batch.steps.map(() => OK_RESULT),
										step_errors: batch.steps.map(() => null),
									}
								: OK_RESULT,
						},
					}));
					response.setHeader("Content-Type", "application/json");
					response.end(
						JSON.stringify({ baton: null, base_url: null, results }),
					);
				}, delayMs),
			);
		});
	});
}

interface WorkerDatabase {
	prepare: (sql: string) => { run: () => Promise<{ results: unknown[] }> };
	dump: () => Promise<ArrayBuffer>;
}

const initializeDB = runInNewContext(
	DB_RUNTIME_CODE_PRODUCTION.replace(
		"export function initializeDB",
		"function initializeDB",
	) + "\ninitializeDB",
	{ AbortSignal, Error },
) as (
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	endpoint: string,
) => WorkerDatabase;

/** The `env.DB` a worker gets, calling the DB service through the handler. */
function workerDatabase(databaseId: string) {
	const failures = new DependencyFailures();
	failures.open("attempt", "deployment");
	const db = initializeDB(
		{
			fetch: async (url, init) => {
				const request = new Request(url, init);
				request.headers.set("X-Ploy-Attempt-Id", "attempt");
				return await failures.fetch(
					request,
					"deployment",
					"db",
					DB_SERVICE_TIMEOUT_MS,
					async (scoped) =>
						await fetch(DB_SERVICE_URL + new URL(scoped.url).pathname, {
							method: "POST",
							headers: scoped.headers,
							body: await scoped.text(),
							signal: scoped.signal,
						}),
				);
			},
		},
		`http://db/runtime/org_1/${databaseId}`,
	);
	return { db, failures };
}

const warn = vi.spyOn(logger, "warn");

function logLine(message: string, databaseId: string) {
	return warn.mock.calls.find(
		([text, fields]) =>
			text === message &&
			(fields as { databaseId?: string }).databaseId === databaseId,
	)?.[1];
}

describe.concurrent("a database that stops answering", () => {
	let server: Server;

	beforeAll(async () => {
		server = startUpstream();
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Missing upstream address");
		}
		upstream.url = `http://127.0.0.1:${String(address.port)}`;
		await import("../src/serve.js");
		await vi.waitFor(async () => {
			expect((await fetch(DB_SERVICE_URL)).ok).toBe(true);
		});
	});

	afterAll(() => {
		for (const timer of timers) {
			clearTimeout(timer);
		}
		server.closeAllConnections();
		server.close();
	});

	it("answers a stalled read from the retry before the worker's call fails", async () => {
		delays.set("stalled_once", (attempt) => (attempt === 1 ? NEVER : 0));
		const { db, failures } = workerDatabase("db_read");

		const start = performance.now();
		const { results } = await db.prepare("SELECT * FROM stalled_once").run();

		expect(results).toEqual([{ value: 1 }]);
		expect(performance.now() - start).toBeLessThan(DB_SERVICE_TIMEOUT_MS);
		expect(received.get("stalled_once")).toBe(2);
		expect(failures.failure("attempt")).toBeUndefined();
	});

	it("does not cut off a read that is slow but alive", async () => {
		delays.set("slow_scan", () => 7_000);
		const { db } = workerDatabase("db_slow");

		const { results } = await db.prepare("SELECT * FROM slow_scan").run();

		expect(results).toEqual([{ value: 1 }]);
	});

	it("sends a stalled write once and logs that it may have committed", async () => {
		delays.set("stalled_write", () => NEVER);
		const { db, failures } = workerDatabase("db_write");

		const start = performance.now();
		const error = (await db
			.prepare("INSERT INTO stalled_write VALUES (1)")
			.run()
			.catch((caught: unknown) => caught)) as Error & { status?: number };

		expect(performance.now() - start).toBeLessThan(DB_SERVICE_TIMEOUT_MS + 500);
		expect(error.name).toBe("PloyServiceUnavailableError");
		expect(error.status).toBe(503);
		expect(error.message).toContain("may have been applied");
		expect(failures.failure("attempt")).toEqual({
			service: "db",
			code: "timeout",
		});
		const line = logLine("DB write stalled", "db_write");
		expect(line).toMatchObject({
			databaseId: "db_write",
			budgetMs: DB_SERVICE_TIMEOUT_MS,
			outcome: "unknown",
			mayHaveCommitted: true,
		});
		expect((line as { durationMs: number }).durationMs).toBeLessThan(
			DB_SERVICE_TIMEOUT_MS,
		);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(received.get("stalled_write")).toBe(1);
	});

	it.each([
		["commented_insert", "INSERT INTO commented_insert (x) /* b */ SELECT 1"],
		[
			"commented_delete",
			"DELETE FROM commented_delete WHERE id IN (/* b */ SELECT 1)",
		],
		[
			"commented_cte",
			"WITH c AS (/* b */ SELECT 1) INSERT INTO commented_cte SELECT * FROM c",
		],
	])(
		"sends a slow write once, wherever its comments are: %s",
		async (table, sql) => {
			delays.set(table, () => 6_000);
			const { db } = workerDatabase(`db_${table}`);

			await db.prepare(`/* a */ ${sql}`).run();

			expect(received.get(table)).toBe(1);
		},
	);

	it("reports a dump that stalls in the middle as unavailable", async () => {
		const { db, failures } = workerDatabase("db_dump");

		await expect(db.dump()).rejects.toMatchObject({
			name: "PloyServiceUnavailableError",
			status: 503,
		});
		expect(failures.failure("attempt")).toEqual({
			service: "db",
			code: "timeout",
		});
	});

	it("does not repeat a read whose caller hung up", async () => {
		delays.set("abandoned_read", () => 6_000);

		await expect(
			fetch(`${DB_SERVICE_URL}/runtime/org_1/db_abandoned_read`, {
				method: "POST",
				body: JSON.stringify({
					method: "prepare",
					query: "SELECT * FROM abandoned_read",
				}),
				signal: AbortSignal.timeout(500),
			}),
		).rejects.toThrow();

		await new Promise((resolve) => setTimeout(resolve, 5_500));
		expect(received.get("abandoned_read")).toBe(1);
	});

	it("logs what became of a write whose caller hung up", async () => {
		delays.set("abandoned_write", () => 1_500);

		await expect(
			fetch(`${DB_SERVICE_URL}/runtime/org_1/db_abandoned`, {
				method: "POST",
				body: JSON.stringify({
					method: "prepare",
					query: "INSERT INTO abandoned_write VALUES (1)",
				}),
				signal: AbortSignal.timeout(500),
			}),
		).rejects.toThrow();

		await vi.waitFor(
			() =>
				expect(logLine("DB write abandoned", "db_abandoned")).toMatchObject({
					outcome: "committed",
					mayHaveCommitted: true,
				}),
			5_000,
		);
		expect(received.get("abandoned_write")).toBe(1);
	});

	it("lets a migration run past the limit of a worker's query", async () => {
		delays.set("rebuilt_table", () => DB_SERVICE_TIMEOUT_MS + 2_000);

		await expect(
			execDatabaseQuery(
				{
					databaseId: "db_migration",
					migration: true,
					query: "CREATE TABLE rebuilt_table (id INTEGER PRIMARY KEY)",
				},
				DB_SERVICE_URL,
			),
		).resolves.toMatchObject({ success: true });
		expect(received.get("rebuilt_table")).toBe(1);
	});
});
