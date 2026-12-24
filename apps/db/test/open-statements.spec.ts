import { createServer, type IncomingMessage, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";
import { DB_RUNTIME_CODE_PRODUCTION } from "@meetploy/shared";

/**
 * The limit on unanswered statements with its default settings and the real
 * time limits, driven over the HTTP routes of the DB service. The stand-in
 * database keeps count itself and finishes a statement even when the client has
 * left.
 */

const LIMIT = 100;
const TEST_INTERVAL_MS = 2_000;
/** What a statement of a worker may take, waiting included. */
const ANSWER_WITHIN_MS = 9_500;
/** When a read without an answer is due to be sent again. */
const READ_AGAIN_AFTER_MS = 4_500;

const { DB_SERVICE_URL, upstream } = vi.hoisted(() => {
	const port = "41519";
	process.env.PORT = port;
	process.env.HOST = "127.0.0.1";
	process.env.QUERY_PLAN_SAMPLE_RATE = "1";
	// An unusable value falls back to the default.
	process.env.DB_MAX_UNANSWERED_STATEMENTS = "0";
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
		// Leaves a read less time than its first attempt may take.
		await sleep(databaseId === "late start" ? 1_700 : 0);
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

/**
 * How the database treats a statement: finish after a while, cut the line, or
 * answer with an SQL error or an HTTP status.
 */
type Behaviour = (
	sql: string,
	nth: number,
) => number | "reset" | "error" | { status: number };

class StandInDatabase {
	public received: string[] = [];
	/** The value of every INSERT that was applied. */
	public rows: string[] = [];

	public constructor(public behaviour: Behaviour = () => 0) {}
}

const databases = new Map<string, StandInDatabase>();

function database(id: string, behaviour?: Behaviour): StandInDatabase {
	const created = new StandInDatabase(behaviour);
	databases.set(id, created);
	return created;
}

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
		void readBody(request).then(async (body) => {
			const id = String(request.headers.authorization).replace("Bearer ", "");
			const target = databases.get(id) ?? database(id);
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
			const outcome = target.behaviour(sql, target.received.length);
			await sleep(typeof outcome === "number" ? outcome : 0);
			for (const [, value] of sql.matchAll(/INSERT INTO t VALUES \((\d+)\)/g)) {
				target.rows.push(value);
			}
			if (outcome === "reset") {
				request.socket.destroy();
				return;
			}
			if (typeof outcome === "object") {
				response.statusCode = outcome.status;
				response.end(`status ${String(outcome.status)}`);
				return;
			}
			response.setHeader("Content-Type", "application/json");
			response.end(
				JSON.stringify({
					baton: null,
					base_url: null,
					results: requests.map(({ type, batch }) => ({
						type: outcome === "error" ? "error" : "ok",
						error: { message: "no such table: t", code: "SQLITE_ERROR" },
						response: {
							type,
							result: batch
								? {
										step_results: batch.steps.map(() => OK_RESULT),
										step_errors: batch.steps.map(() => null),
									}
								: OK_RESULT,
						},
					})),
				}),
			);
		});
	});
}

interface Answer {
	ok: boolean;
	notSent: boolean;
	error?: string;
	ms: number;
}

/** Sends one request the way the platform does, with the given budget. */
async function send(
	databaseId: string,
	body: Record<string, unknown>,
	{
		budgetMs = 10_000,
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
	const text = await response.text();
	const ms = performance.now() - start;
	return {
		ok: response.ok,
		notSent: response.headers.get("X-Ploy-Db-Not-Sent") === "true",
		error: response.ok
			? undefined
			: (JSON.parse(text) as { error: string }).error,
		ms,
	};
}

const insert = (value: number) => ({
	method: "prepare",
	query: `INSERT INTO t VALUES (${String(value)})`,
});
const SELECT = { method: "prepare", query: "SELECT 1" };

function times<T>(count: number, make: (index: number) => T): T[] {
	return Array.from({ length: count }, (_, index) => make(index));
}

interface WorkerDatabase {
	prepare: (sql: string) => { run: () => Promise<unknown> };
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

/** The `env.DB` of a worker whose handler allows `budgetMs` per call. */
function workerDatabase(databaseId: string, budgetMs: number): WorkerDatabase {
	return initializeDB(
		{
			fetch: async (url, init) => {
				const headers = new Headers(init.headers);
				headers.set("X-Ploy-Db-Budget-Ms", String(budgetMs));
				return await fetch(DB_SERVICE_URL + new URL(url).pathname, {
					...init,
					headers,
				});
			},
		},
		`http://db/runtime/org_1/${databaseId}`,
	);
}

const warn = vi.spyOn(logger, "warn");
const info = vi.spyOn(logger, "info");

function lines(spy: { mock: { calls: unknown[][] } }, databaseId: string) {
	return spy.mock.calls.filter(
		([, fields]) =>
			(fields as { databaseId?: string } | undefined)?.databaseId ===
			databaseId,
	);
}

/** Sends `perSecond` requests for a while, and gives their answers in order. */
async function load(
	databaseId: string,
	perSecond: number,
	seconds: number,
	body: (index: number) => Record<string, unknown> = () => SELECT,
): Promise<Answer[]> {
	const start = performance.now();
	const answers: Array<Promise<Answer>> = [];
	for (let index = 0; index < perSecond * seconds; index++) {
		await sleep(start + (index * 1_000) / perSecond - performance.now());
		answers.push(send(databaseId, body(index)));
	}
	return await Promise.all(answers);
}

const failed = (answers: Answer[]) => answers.filter(({ ok }) => !ok);

/** Leaves the database with as many unanswered statements as it may have. */
async function exhaust(databaseId: string): Promise<StandInDatabase> {
	const target = database(databaseId, () => 60_000);
	const answers = await Promise.all(
		times(LIMIT, (index) =>
			send(databaseId, insert(index), { budgetMs: 1_000 }),
		),
	);
	expect(answers.some(({ ok, notSent }) => ok || notSent)).toBe(false);
	return target;
}

describe.concurrent("the limit on unanswered statements", () => {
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

	it.sequential("does not slow another database down", async () => {
		database("busy", () => 60_000);
		database("quiet", () => 5);
		const median = async () => {
			const samples: number[] = [];
			for (let index = 0; index < 40; index++) {
				samples.push((await send("quiet", SELECT)).ms);
			}
			return samples.sort((a, b) => a - b)[20];
		};
		const before = await median();

		const burst = Promise.all(
			times(300, (index) => send("busy", insert(index), { budgetMs: 2_000 })),
		);
		await sleep(50);
		const during = await median();

		expect(during).toBeLessThan(before + 25);
		await burst;
	});

	it.sequential.each([
		[200, 5],
		[200, 20],
		[500, 20],
	])("answers %i statements at once of %i ms each", async (count, ms) => {
		const id = `burst ${String(count)} ${String(ms)}`;
		const target = database(id, () => ms);

		const answers = await Promise.all(
			times(count, (index) => send(id, insert(index))),
		);

		expect(failed(answers)).toEqual([]);
		expect(target.rows.map(Number).sort((a, b) => a - b)).toEqual(
			times(count, (index) => index),
		);
	});

	it.each([
		[200, 100],
		[100, 500],
		[10, 8_000],
	])("answers %i statements a second of %i ms each", async (rate, ms) => {
		const id = `steady ${String(rate)} ${String(ms)}`;
		database(id, () => ms);
		expect(failed(await load(id, rate, 3))).toEqual([]);
	});

	it("answers short reads next to long reports", async () => {
		database("reports", (sql) => (sql.includes("INSERT") ? 8_000 : 20));
		const reports = times(12, (index) => send("reports", insert(index)));

		expect(failed(await load("reports", 10, 14))).toEqual([]);
		expect(failed(await Promise.all(reports))).toEqual([]);
	}, 30_000);

	it("answers reads while all writes are blocked", async () => {
		const target = database("locked", (sql) =>
			sql.includes("INSERT") ? 60_000 : 20,
		);
		const [reads, writes] = await Promise.all([
			load("locked", 12, 25),
			load("locked", 10, 25, insert),
		]);

		expect(failed(reads)).toEqual([]);
		// They are sent as before, so none of them is called "not sent".
		expect(writes.some(({ notSent }) => notSent)).toBe(false);
		expect(
			target.received.filter((sql) => sql.includes("INSERT")),
		).toHaveLength(writes.length);
	}, 45_000);

	it.each([3, 6, 8, 10])(
		"loses nothing in a stall of %i s that could still be answered",
		async (seconds) => {
			const id = `stall ${String(seconds)}`;
			const stallEndsAt = performance.now() + seconds * 1_000;
			database(id, () => Math.max(0, stallEndsAt - performance.now()) + 20);

			const answers = await load(id, 30, seconds, insert);

			const tooEarly = answers.filter(
				(_answer, index) =>
					(index * 1_000) / 30 + ANSWER_WITHIN_MS < seconds * 1_000 + 300,
			).length;
			expect(failed(answers).length).toBeLessThanOrEqual(tooEarly);
		},
		30_000,
	);

	it.each([
		[6, 30],
		[8, 10],
	])(
		"after a stall of %i s, answers reads that were lost at %i a second",
		async (seconds, perSecond) => {
			const id = `lost ${String(seconds)} ${String(perSecond)}`;
			const stallEndsAt = performance.now() + seconds * 1_000;
			const target = database(id, () =>
				performance.now() < stallEndsAt ? 60_000 : 20,
			);

			const answers = await load(id, perSecond, seconds, (index) => ({
				method: "prepare",
				query: `SELECT ${String(index)} FROM t`,
			}));

			// Only a read whose second copy was due in the stall can lose both.
			const tooEarly = answers.filter(
				(_answer, index) =>
					(index * 1_000) / perSecond + READ_AGAIN_AFTER_MS < seconds * 1_000,
			).length;
			expect(failed(answers).length).toBeLessThanOrEqual(tooEarly);
			const reads = target.received.filter((sql) => sql.startsWith("SELECT"));
			const copies = times(
				answers.length,
				(index) =>
					reads.filter((sql) => sql === `SELECT ${String(index)} FROM t`)
						.length,
			);
			expect(Math.max(...copies)).toBe(2);
		},
		30_000,
	);

	it("sends a stalled database little, and everything once it is back", async () => {
		const stallMs = 15_000;
		const stallEndsAt = performance.now() + stallMs;
		// What it got during the stall is lost, and it comes back slower.
		const target = database("full stall", () =>
			performance.now() < stallEndsAt ? 60_000 : 2_500,
		);

		const during = load("full stall", 30, stallMs / 1_000, (index) =>
			index % 2 ? SELECT : insert(index),
		);
		await sleep(stallEndsAt - performance.now() - 100);
		expect(target.received.length).toBeGreaterThan(LIMIT);
		expect(target.received.length).toBeLessThanOrEqual(
			LIMIT + 1 + stallMs / TEST_INTERVAL_MS,
		);
		await sleep(100);

		expect(failed(await load("full stall", 10, 10))).toEqual([]);
		// A statement that is called "not sent" was not.
		const applied = target.received.join();
		for (const [index, answer] of (await during).entries()) {
			expect(answer.ms).toBeLessThan(10_000);
			if (answer.notSent && index % 2 === 0) {
				expect(applied).not.toContain(`(${String(index)})`);
			}
		}
	}, 60_000);

	it("takes an error of the database as an answer", async () => {
		const target = await exhaust("error");
		target.behaviour = (_sql, nth) => (nth === LIMIT + 1 ? "error" : 0);
		await sleep(TEST_INTERVAL_MS);

		expect((await send("error", SELECT)).error).toContain("no such table");
		const next = await Promise.all(times(20, () => send("error", SELECT)));
		expect(failed(next)).toEqual([]);
	});

	it.each([403, 429, 500])(
		"takes the HTTP status %i as an answer",
		async (status) => {
			const id = `status ${String(status)}`;
			const target = await exhaust(id);
			target.behaviour = () => ({ status });
			await sleep(TEST_INTERVAL_MS);

			expect((await send(id, SELECT)).error).toContain(String(status));
			for (const answer of await Promise.all(
				times(20, () => send(id, SELECT)),
			)) {
				expect(answer).toMatchObject({ ok: false, notSent: false });
				expect(answer.error).toContain(String(status));
				expect(answer.ms).toBeLessThan(1_000);
			}
		},
	);

	it("takes a gateway that cannot reach the database for no answer", async () => {
		const target = await exhaust("gateway");
		target.behaviour = () => ({ status: 502 });
		await sleep(TEST_INTERVAL_MS);

		expect((await send("gateway", insert(1))).error).toContain("502");
		expect(await send("gateway", insert(2), { budgetMs: 1_000 })).toMatchObject(
			{ ok: false, notSent: true },
		);
	});

	it("does not count connections that the database cuts", async () => {
		const target = database("restarted", (_sql, nth) =>
			nth <= 2 * LIMIT ? "reset" : 0,
		);
		const answers = await Promise.all(
			times(2 * LIMIT, (index) => send("restarted", insert(index))),
		);

		// They may have been applied, so they are not sent again either.
		expect(answers.some(({ ok, notSent }) => ok || notSent)).toBe(false);
		expect(target.received).toHaveLength(2 * LIMIT);
		expect((await send("restarted", SELECT)).ok).toBe(true);
	});

	it("never sends the statement of a caller that left", async () => {
		const target = await exhaust("left");
		target.behaviour = () => 0;

		await expect(
			send("left", insert(999), { signal: AbortSignal.timeout(200) }),
		).rejects.toThrow();

		// This one waits until it may test the database, and would bring it along.
		expect((await send("left", SELECT)).ok).toBe(true);
		await sleep(200);
		expect(target.received.join()).not.toContain("(999)");
	});

	it("holds back every kind of request", async () => {
		const target = await exhaust("kinds");
		const kinds = [
			SELECT,
			{ method: "batch", statements: [{ query: "SELECT 1" }] },
			{ method: "exec", query: "CREATE TABLE a (x); CREATE TABLE b (x)" },
			{ method: "migrate", query: "CREATE TABLE a (x)" },
			{ method: "dump" },
			{ method: "prepare", query: "SELECT vector_extract(v) FROM t" },
		];

		const answers = await Promise.all(
			kinds.map((body) => send("kinds", body, { budgetMs: 1_500 })),
		);

		for (const answer of answers) {
			expect(answer).toMatchObject({ ok: false, notSent: true });
			expect(answer.error).toContain("not sent");
			expect(answer.ms).toBeLessThan(1_500);
		}
		expect(target.received).toHaveLength(LIMIT);
	});

	it("sends a lost read again, but does not test a stalled database with it", async () => {
		const budgetMs = 3_000;
		const lost = database("lost", (_sql, nth) => (nth <= 20 ? 60_000 : 0));
		const answers = await Promise.all(
			times(20, () => send("lost", SELECT, { budgetMs })),
		);
		expect(failed(answers)).toEqual([]);
		expect(lost.received).toHaveLength(40);

		const stalled = database("silent", () => 60_000);
		await Promise.all(times(LIMIT, () => send("silent", SELECT, { budgetMs })));
		expect(stalled.received).toHaveLength(LIMIT);
	});

	it("never calls a read 'not sent' once it was sent", async () => {
		const budgetMs = 3_000;
		const target = database("late start", () => 60_000);

		const answer = await send("late start", SELECT, { budgetMs });

		expect(target.received).toHaveLength(1);
		expect(answer).toMatchObject({ ok: false, notSent: false });
		expect(answer.ms).toBeLessThan(budgetMs - 300);
	});

	it("tells the worker whether a statement was sent", async () => {
		await exhaust("worker");
		const run = async (budgetMs: number) =>
			await workerDatabase("worker", budgetMs)
				.prepare(insert(1).query)
				.run()
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
		const unavailable = { name: "PloyServiceUnavailableError", status: 503 };

		expect(await run(1_000)).toMatchObject({ ...unavailable, notSent: true });
		await sleep(TEST_INTERVAL_MS);
		expect(await run(1_000)).toMatchObject({ ...unavailable, notSent: false });
	});

	it("logs the start and the end of the refusals, not each of them", async () => {
		const target = await exhaust("logged");
		const answers = await Promise.all(
			times(50, (index) =>
				send(
					"logged",
					{ ...insert(index), organizationId: "org_1" },
					{ budgetMs: 1_500 },
				),
			),
		);
		expect(answers.every(({ notSent }) => notSent)).toBe(true);
		target.behaviour = () => 0;
		expect((await send("logged", SELECT)).ok).toBe(true);

		const refusals = lines(warn, "logged").filter(([message]) =>
			String(message).includes("refused"),
		);
		expect(refusals).toEqual([
			[
				"DB statements refused",
				{
					databaseId: "logged",
					unanswered: LIMIT,
					waiting: 49,
					maxUnanswered: LIMIT,
				},
			],
		]);
		expect(lines(info, "logged")).toEqual([
			[
				"DB statements accepted again",
				expect.objectContaining({ refused: 50 }),
			],
		]);
	});
});
