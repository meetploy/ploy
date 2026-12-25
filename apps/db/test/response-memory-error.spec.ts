import { createServer, type IncomingMessage, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { renderPlatformMetrics } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

/**
 * A database server that refuses an answer for lack of memory, driven over the
 * HTTP routes of the DB service. The stand-in server reports it the way libSQL
 * reports any error of a statement: HTTP 200 with the error in the body.
 */

const LIMIT = 3;
/** With this budget, a silent read is sent again after a second. */
const BUDGET_MS = 3_000;
/** Longer than the pause before a read is sent again. */
const AFTER_PAUSE_MS = 700;
const LATE_START = "late start";

const { DB_SERVICE_URL, upstream } = vi.hoisted(() => {
	const port = "41520";
	process.env.PORT = port;
	process.env.HOST = "127.0.0.1";
	process.env.QUERY_PLAN_SAMPLE_RATE = "0";
	process.env.DB_MAX_UNANSWERED_STATEMENTS = "3";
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
	getDatabasePlacementWithPrimary: async (databaseId: string) => {
		// Leaves less time than the pause before a second request takes.
		await sleep(databaseId === LATE_START ? 2_100 : 0);
		return {
			namespace: databaseId,
			storageGroupId: "test",
			url: upstream.url,
			// Tells the stand-in which database is meant.
			authToken: databaseId,
		};
	},
	deleteTursoDatabaseStorage: vi.fn(),
	getTursoPitrOldestTimestamp: vi.fn(),
	getTursoReadOnlyGroupAuthToken: vi.fn(),
}));

interface SqlError {
	message: string;
	code: string;
}

const REFUSED: SqlError = {
	message: "Resource exhausted: mem_hrana_response",
	code: "SQLITE_UNKNOWN",
};
const ERROR_CODE = "DB_RESPONSE_MEMORY";
/** What a caller reads in the error, before and after it has its own code. */
const ERROR_MESSAGE =
	"SQLITE_UNKNOWN: Resource exhausted: mem_hrana_response (SQLITE_UNKNOWN): Resource exhausted: mem_hrana_response (SQLITE_UNKNOWN)";

interface Reply {
	afterMs?: number;
	error?: SqlError;
	/** The error of the first statement of a batch, not of the whole request. */
	inStep?: boolean;
}

/** How the server treats the n-th request with this SQL. */
type Behaviour = (sql: string, nth: number) => Reply;

interface StandInDatabase {
	behaviour: Behaviour;
	received: string[];
}

const databases = new Map<string, StandInDatabase>();

function database(id: string, behaviour: Behaviour): StandInDatabase {
	const created = { behaviour, received: [] };
	databases.set(id, created);
	return created;
}

const refusedOnce: Behaviour = (_sql, nth) =>
	nth === 1 ? { error: REFUSED } : {};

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

function pipelineResult(
	{ type, batch }: PipelineRequest,
	{ error, inStep }: Reply,
) {
	if (error && !inStep) {
		return { type: "error", error };
	}
	return {
		type: "ok",
		response: {
			type,
			result: batch
				? {
						step_results: batch.steps.map((_, index) =>
							error && index > 0 ? null : OK_RESULT,
						),
						step_errors: batch.steps.map((_, index) =>
							error && index === 1 ? error : null,
						),
					}
				: OK_RESULT,
		},
	};
}

function startUpstream(): Server {
	return createServer((request, response) => {
		void readBody(request).then(async (body) => {
			const id = String(request.headers.authorization).replace("Bearer ", "");
			const target = databases.get(id) ?? database(id, () => ({}));
			const requests = body
				? (JSON.parse(body) as { requests: PipelineRequest[] }).requests
				: [];
			const sql =
				requests
					.flatMap((entry) => [
						entry.stmt?.sql,
						...(entry.batch?.steps.map((step) => step.stmt.sql) ?? []),
					])
					.filter(Boolean)
					.join(";") || "DUMP";

			target.received.push(sql);
			const reply = target.behaviour(
				sql,
				target.received.filter((entry) => entry === sql).length,
			);
			await sleep(reply.afterMs ?? 0);
			if (request.url === "/dump") {
				response.statusCode = 500;
				response.end(reply.error?.message);
				return;
			}
			response.setHeader("Content-Type", "application/json");
			response.end(
				JSON.stringify({
					baton: null,
					base_url: null,
					results: requests.map((entry) => pipelineResult(entry, reply)),
				}),
			);
		});
	});
}

interface Answer {
	status: number;
	diagnosticCode: string | null;
	notSent: boolean;
	body: unknown;
	ms: number;
}

async function send(
	databaseId: string,
	body: Record<string, unknown>,
	{
		budgetMs = BUDGET_MS,
		signal,
	}: { budgetMs?: number; signal?: AbortSignal } = {},
): Promise<Answer> {
	const start = performance.now();
	const response = await fetch(`${DB_SERVICE_URL}/`, {
		method: "POST",
		headers: { "X-Ploy-Db-Budget-Ms": String(budgetMs) },
		body: JSON.stringify({ databaseId, ...body }),
		signal,
	});
	return {
		status: response.status,
		diagnosticCode: response.headers.get("X-Ploy-Error-Code"),
		notSent: response.headers.has("X-Ploy-Db-Not-Sent"),
		body: await response.json(),
		ms: performance.now() - start,
	};
}

const prepare = (query: string, params?: unknown[]) => ({
	method: "prepare",
	query,
	params,
});
const SELECT = prepare("SELECT 1");
const insert = (value: number) =>
	prepare(`INSERT INTO t VALUES (${String(value)})`);

const ANSWERED = { status: 200, body: { success: true } };
const FAILED = {
	status: 500,
	diagnosticCode: "internal",
	notSent: false,
	body: {
		results: [],
		success: false,
		error: ERROR_MESSAGE,
		errorCode: "internal",
	},
};

const warn = vi.spyOn(logger, "warn");
const error = vi.spyOn(logger, "error");
// eslint-disable-next-line no-console
const workerLog = vi.spyOn(console, "log");

function errorCodes(
	spy: { mock: { calls: unknown[][] } },
	message: string,
): unknown[] {
	return spy.mock.calls
		.filter(([text]) => text === message)
		.map(([, fields]) => (fields as { errorCode?: unknown }).errorCode);
}
const failures = () => errorCodes(error, "DB request failed");
const retries = () => errorCodes(warn, "Retrying libSQL request");

function counters(): Record<string, number> {
	const series =
		/^ploy_db_response_memory_errors_total\{outcome="(\w+)"\} (\d+)$/gm;
	return Object.fromEntries(
		[...renderPlatformMetrics().matchAll(series)].map(([, outcome, total]) => [
			outcome,
			Number(total),
		]),
	);
}

let countersBefore: Record<string, number> = {};

/** The outcomes counted since the test began. */
function counted(): Record<string, number> {
	return Object.fromEntries(
		Object.entries(counters())
			.map(([outcome, total]): [string, number] => [
				outcome,
				total - (countersBefore[outcome] ?? 0),
			])
			.filter(([, count]) => count !== 0),
	);
}

describe("an answer that the server refuses for lack of memory", () => {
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
		server.closeAllConnections();
		server.close();
	});

	beforeEach(() => {
		warn.mockClear();
		error.mockClear();
		workerLog.mockClear();
		countersBefore = counters();
	});

	it("sends a plain read again, and the caller sees only the answer", async () => {
		const target = database("once", refusedOnce);

		expect(await send("once", SELECT)).toMatchObject(ANSWERED);

		expect(target.received).toHaveLength(2);
		expect(retries()).toEqual([ERROR_CODE]);
		expect(failures()).toEqual([]);
		expect(workerLog).not.toHaveBeenCalled();
		expect(counted()).toEqual({ retried_answered: 1 });
	});

	it("gives up after the second request, with the same answer as before", async () => {
		const target = database("twice", () => ({ error: REFUSED }));

		expect(await send("twice", SELECT)).toMatchObject(FAILED);

		expect(target.received).toHaveLength(2);
		expect(failures()).toEqual([ERROR_CODE]);
		expect(counted()).toEqual({ retried_failed: 1 });
	});

	it("counts another error of the second request as an answer", async () => {
		const target = database("then an error", (_sql, nth) => ({
			error:
				nth === 1
					? REFUSED
					: { message: "no such table: t", code: "SQLITE_ERROR" },
		}));

		expect(await send("then an error", SELECT)).toMatchObject({
			status: 500,
			diagnosticCode: "invalid_input",
		});

		expect(target.received).toHaveLength(2);
		expect(failures()).toEqual(["SQLITE_ERROR"]);
		expect(counted()).toEqual({ retried_answered: 1 });
	});

	const batch = (...queries: string[]) => ({
		method: "batch",
		statements: queries.map((query) => ({ query })),
	});
	const single = [
		["an INSERT", insert(1)],
		["an INSERT with rows", prepare("INSERT INTO t SELECT 1 RETURNING x")],
		["an UPDATE", prepare("UPDATE t SET x = 1")],
		["a CTE that writes", prepare("WITH c AS (SELECT 1) DELETE FROM t")],
		["a read before a write", prepare("SELECT 1; DELETE FROM t")],
	] as const;
	const several = [
		["a batch of one read", batch("SELECT 1")],
		["a batch of reads", batch("SELECT 1", "SELECT 2")],
		["a batch with a write", batch("SELECT 1", "DELETE FROM t")],
		["a script", { method: "exec", query: "SELECT 1; SELECT 2" }],
		["a migration", { method: "migrate", query: "CREATE TABLE a (x)" }],
	] as const;

	it.each<[string, Record<string, unknown>, boolean]>([
		...[...single, ...several].map(
			([name, body]): [string, Record<string, unknown>, boolean] => [
				name,
				body,
				false,
			],
		),
		...several.map(
			([name, body]): [string, Record<string, unknown>, boolean] => [
				`${name}, in one step`,
				body,
				true,
			],
		),
	])("sends %s only once", async (name, body, inStep) => {
		const target = database(name, (_sql, nth) =>
			nth === 1 ? { error: REFUSED, inStep } : {},
		);

		expect(await send(name, body)).toMatchObject({
			...FAILED,
			body: {
				...FAILED.body,
				error: expect.stringContaining(REFUSED.message),
			},
		});
		await sleep(AFTER_PAUSE_MS);

		expect(target.received).toHaveLength(1);
		expect(retries()).toEqual([]);
		expect(failures()).toEqual([ERROR_CODE]);
		expect(counted()).toEqual({ not_retried: 1 });
	});

	it("never sends a dump again", async () => {
		const target = database("dump", () => ({ error: REFUSED }));

		expect((await send("dump", { method: "dump" })).status).toBe(500);

		expect(target.received).toEqual(["DUMP"]);
		expect(counted()).toEqual({});
	});

	it("sends only the refused read of a list of statements again", async () => {
		const target = database("multi", (sql, nth) =>
			sql === "SELECT 1" && nth === 1 ? { error: REFUSED } : {},
		);

		const answer = await send("multi", {
			method: "multi",
			query: "DELETE FROM t; SELECT 1; SELECT 2",
		});

		expect(answer.body).toMatchObject([
			{ success: true },
			{ success: true },
			{ success: true },
		]);
		expect(target.received).toEqual([
			"DELETE FROM t",
			"SELECT 1",
			"SELECT 1",
			"SELECT 2",
		]);
	});

	it("sends no second request when the budget is nearly used up", async () => {
		const late = database(LATE_START, refusedOnce);
		expect(await send(LATE_START, SELECT)).toMatchObject(FAILED);
		expect(late.received).toHaveLength(1);

		const short = database("short", refusedOnce);
		expect(await send("short", SELECT, { budgetMs: 1_000 })).toMatchObject(
			FAILED,
		);
		expect(short.received).toHaveLength(1);

		expect(counted()).toEqual({ not_retried: 2 });
	});

	it.each([
		["before the refusal", 100, 300],
		["in the pause after it", 150, 0],
	])(
		"sends no second request when the caller leaves %s",
		async (when, leavesAfterMs, afterMs) => {
			const target = database(when, (_sql, nth) => ({
				...refusedOnce("", nth),
				afterMs,
			}));

			await expect(
				send(when, SELECT, { signal: AbortSignal.timeout(leavesAfterMs) }),
			).rejects.toThrow();
			await sleep(afterMs + AFTER_PAUSE_MS);

			expect(target.received).toHaveLength(1);
			expect(counted()).toEqual({ not_retried: 1 });
		},
	);

	it.each<[string, Reply, Reply, object, Record<string, number>]>([
		[
			"the first is refused",
			{ afterMs: 1_500, error: REFUSED },
			{ afterMs: 1_000 },
			ANSWERED,
			{ retried_answered: 1 },
		],
		[
			"the second is refused",
			{ afterMs: 1_500 },
			{ error: REFUSED },
			ANSWERED,
			{ retried_answered: 1 },
		],
		[
			"both are refused",
			{ afterMs: 1_300, error: REFUSED },
			{ afterMs: 600, error: REFUSED },
			FAILED,
			{ retried_failed: 1 },
		],
	])(
		"sends no third request of a slow read when %s",
		async (when, first, second, answer, outcomes) => {
			const target = database(when, (_sql, nth) =>
				nth === 1 ? first : nth === 2 ? second : {},
			);

			expect(await send(when, SELECT)).toMatchObject(answer);
			await sleep(AFTER_PAUSE_MS);

			expect(target.received).toHaveLength(2);
			expect(retries()).toEqual(["ETIMEDOUT"]);
			expect(counted()).toEqual(outcomes);
		},
	);

	const unanswered = (id: string, count: number) =>
		Array.from({ length: count }, (_, index) =>
			send(id, insert(index), { budgetMs: 1_000 }),
		);

	it("sends a slow read again whose second copy still waits for its turn", async () => {
		const target = database("held back", (sql, nth) =>
			sql.startsWith("INSERT")
				? { afterMs: 60_000 }
				: nth === 1
					? { afterMs: 1_300, error: REFUSED }
					: {},
		);
		const stalled = unanswered("held back", LIMIT - 1);
		await sleep(50);

		expect(await send("held back", SELECT)).toMatchObject(ANSWERED);

		expect(target.received.filter((sql) => sql === "SELECT 1")).toHaveLength(2);
		expect(retries()).toEqual([ERROR_CODE]);
		expect(counted()).toEqual({ retried_answered: 1 });
		await Promise.all(stalled);
	});

	it("is an answer that lets the waiting statements go on, before the second request", async () => {
		const target = database("limit", (sql, nth) =>
			sql === "SELECT 1"
				? nth === 1
					? { afterMs: 400, error: REFUSED }
					: {}
				: { afterMs: sql.startsWith("INSERT") ? 60_000 : 1_500 },
		);
		const stalled = unanswered("limit", LIMIT - 1);
		await sleep(50);
		const read = send("limit", SELECT, { budgetMs: 10_000 });
		await sleep(50);
		const waiting = Array.from({ length: 5 }, (_, index) =>
			send("limit", prepare(`UPDATE t SET x = ${String(index)}`), {
				budgetMs: 10_000,
			}),
		);
		const received = (verb: string) =>
			target.received.filter((sql) => sql.startsWith(verb)).length;

		await sleep(200);
		expect(received("UPDATE")).toBe(0);
		await sleep(400);
		expect(received("UPDATE")).toBe(5);

		// They are more than the limit, so the second request waits for one of them.
		await sleep(600);
		expect(received("SELECT")).toBe(1);
		expect(await read).toMatchObject(ANSWERED);
		expect(received("SELECT")).toBe(2);
		for (const answer of await Promise.all(waiting)) {
			expect(answer).toMatchObject(ANSWERED);
		}
		await Promise.all(stalled);
	});

	it.each<[SqlError, string]>([
		[
			{ message: "Resource exhausted: other", code: "SQLITE_UNKNOWN" },
			"internal",
		],
		[{ message: "mem_hrana_response", code: "SQLITE_UNKNOWN" }, "internal"],
		[
			{
				message: `SQLite error: no such column: ${REFUSED.message}`,
				code: "SQLITE_UNKNOWN",
			},
			"internal",
		],
		[{ ...REFUSED, code: "SQLITE_CONSTRAINT" }, "invalid_input"],
	])("leaves the error %j as it is", async (sqlError, diagnosticCode) => {
		const id = `${sqlError.code} ${sqlError.message}`;
		const target = database(id, () => ({ error: sqlError }));

		expect(await send(id, SELECT)).toMatchObject({
			status: 500,
			diagnosticCode,
		});
		await sleep(AFTER_PAUSE_MS);

		expect(target.received).toHaveLength(1);
		expect(failures()).toEqual([sqlError.code]);
		expect(counted()).toEqual({});
	});

	it("logs neither the SQL nor its parameters", async () => {
		database("private", () => ({ error: REFUSED }));

		await send(
			"private",
			prepare("SELECT 'in the sql' WHERE x = ?", ["bound"]),
		);
		await send("private", prepare("UPDATE t SET x = 'in the sql'", ["bound"]));

		expect(failures()).toEqual([ERROR_CODE, ERROR_CODE]);
		const logged = JSON.stringify([
			warn.mock.calls,
			error.mock.calls,
			workerLog.mock.calls,
		]);
		expect(logged).not.toContain("in the sql");
		expect(logged).not.toContain("bound");
	});
});
