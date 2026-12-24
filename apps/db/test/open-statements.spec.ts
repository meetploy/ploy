import { createServer, type IncomingMessage, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";
import { DB_RUNTIME_CODE_PRODUCTION } from "@meetploy/shared";

/**
 * The limit on open statements, driven over the HTTP routes of the DB service
 * against a stand-in database that keeps count itself and finishes a statement
 * even when the client has left.
 */

const HOLD_MS = 8_000;
const MAX_OPEN = 12;
const MAX_WAITING = 100;

const { DB_SERVICE_URL, upstream } = vi.hoisted(() => {
	const port = "41519";
	process.env.PORT = port;
	process.env.HOST = "127.0.0.1";
	process.env.QUERY_PLAN_SAMPLE_RATE = "1";
	process.env.DB_UNANSWERED_STATEMENT_HOLD_MS = "8000";
	// Unusable values fall back to the defaults, 12 and 100.
	process.env.DB_MAX_OPEN_STATEMENTS = "0";
	process.env.DB_MAX_WAITING_STATEMENTS = "-5";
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

/** How the database treats a statement: finish after a while, or cut the line. */
type Behaviour = (sql: string, nth: number) => number | "reset";

class StandInDatabase {
	public open = 0;
	public mostOpen = 0;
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
			target.open++;
			target.mostOpen = Math.max(target.mostOpen, target.open);
			const outcome = target.behaviour(sql, target.received.length);
			await sleep(outcome === "reset" ? 0 : outcome);
			target.open--;
			for (const [, value] of sql.matchAll(/INSERT INTO t VALUES \((\d+)\)/g)) {
				target.rows.push(value);
			}
			if (outcome === "reset") {
				request.socket.destroy();
				return;
			}
			response.setHeader("Content-Type", "application/json");
			response.end(
				JSON.stringify({
					baton: null,
					base_url: null,
					results: requests.map(({ type, batch }) => ({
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
const error = vi.spyOn(logger, "error");

function lines(spy: { mock: { calls: unknown[][] } }, databaseId: string) {
	return spy.mock.calls.filter(
		([, fields]) =>
			(fields as { databaseId?: string } | undefined)?.databaseId ===
			databaseId,
	);
}

describe.concurrent("the limit on open statements", () => {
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

	// These measure time, so nothing else runs next to them.
	it.sequential("does not slow another database down", async () => {
		database("busy", () => 400);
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
			times(100, (index) => send("busy", insert(index))),
		);
		await sleep(50);
		const during = await median();

		expect(during).toBeLessThan(before + 25);
		await burst;
	});

	it.sequential(
		"answers within the budget, and 'not sent' is always true",
		async () => {
			const budgetMs = 2_000;
			const target = database("overloaded", () => 1_000);

			const answers = await Promise.all(
				times(150, (index) => send("overloaded", insert(index), { budgetMs })),
			);
			await vi.waitFor(() => expect(target.open).toBe(0), 5_000);

			expect(target.mostOpen).toBe(MAX_OPEN);
			const applied = target.rows.map(Number);
			expect(new Set(applied).size).toBe(applied.length);
			for (const [index, answer] of answers.entries()) {
				expect(answer.ms).toBeLessThan(budgetMs);
				if (answer.ok) {
					expect(applied).toContain(index);
				} else if (answer.notSent) {
					expect(applied).not.toContain(index);
					expect(answer.error).toContain("not sent");
				} else {
					expect(answer.error).toContain("may have been applied");
				}
			}
			expect(answers.some(({ ok }) => ok)).toBe(true);
			expect(answers.some(({ notSent }) => notSent)).toBe(true);
		},
	);

	it.sequential(
		"keeps answering others next to queries that always time out",
		async () => {
			const target = database("mixed", (sql) =>
				sql.includes("INSERT") ? 60_000 : 20,
			);
			const measure = async (seconds: number) => {
				const samples: number[] = [];
				const until = performance.now() + seconds * 1_000;
				while (performance.now() < until) {
					const answers = await Promise.all(
						times(3, () => send("mixed", SELECT, { budgetMs: 3_000 })),
					);
					expect(answers.every(({ ok }) => ok)).toBe(true);
					samples.push(...answers.map(({ ms }) => ms));
				}
				samples.sort((a, b) => a - b);
				return {
					median: samples[Math.floor(samples.length / 2)],
					p99: samples[Math.floor(samples.length * 0.99)],
				};
			};
			const alone = await measure(1);

			let slow = 0;
			const stream = setInterval(() => {
				void send("mixed", insert(slow++), { budgetMs: 3_000 });
			}, 500);
			const next = await measure(12);
			clearInterval(stream);

			expect(target.received.join().match(/INSERT/g)).toHaveLength(slow);
			expect(slow).toBeGreaterThan(MAX_OPEN + 5);
			expect(next.median).toBeLessThan(alone.median + 10);
			expect(next.p99).toBeLessThan(alone.p99 + 100);
		},
		20_000,
	);

	it.sequential(
		"sends one at a time in a stall, and all again after the first answer",
		async () => {
			let stalled = true;
			const budgetMs = 2_500;
			const target = database("stall", () => (stalled ? 60_000 : 0));
			const answers: Array<Promise<Answer>> = [];
			const start = performance.now();
			while (performance.now() - start < 6_000) {
				answers.push(
					send("stall", insert(answers.length), { budgetMs }),
					send("stall", SELECT, { budgetMs }),
				);
				await sleep(50);
			}
			const sent = target.open;
			expect((await Promise.all(answers)).some(({ ok }) => ok)).toBe(false);

			// The first 12 give up after 2 s. From then on there is one at a time,
			// each for at least the half of its budget that waiting leaves it.
			expect(sent).toBeGreaterThan(MAX_OPEN);
			expect(sent).toBeLessThanOrEqual(MAX_OPEN + 1 + 4_000 / 1_000);

			stalled = false;
			expect((await send("stall", SELECT, { budgetMs })).ok).toBe(true);
			const after = await Promise.all(
				times(30, () => send("stall", SELECT, { budgetMs })),
			);
			expect(after.every(({ ok }) => ok)).toBe(true);
			expect(Math.max(...after.map(({ ms }) => ms))).toBeLessThan(500);
		},
		15_000,
	);

	it.sequential(
		"answers again after many queries timed out at once",
		async () => {
			database("quiet hour", (sql) => (sql.includes("INSERT") ? 60_000 : 0));
			const slow = await Promise.all(
				times(MAX_OPEN * 2, (index) =>
					send("quiet hour", insert(index), { budgetMs: 1_500 }),
				),
			);
			expect(slow.some(({ ok }) => ok)).toBe(false);

			const answer = await send("quiet hour", SELECT);

			expect(answer.ok).toBe(true);
			expect(answer.ms).toBeLessThan(200);
		},
	);

	it.sequential(
		"counts abandoned statements until the hold time is over",
		async () => {
			const target = database("abandoned", () => 60_000);
			const wave = async () =>
				await Promise.all(
					times(MAX_OPEN, (index) =>
						send("abandoned", insert(index), { budgetMs: 1_500 }),
					),
				);

			const first = await wave();
			const timedOutAt = performance.now();
			expect(first.some(({ ok, notSent }) => ok || notSent)).toBe(false);

			const second = await wave();
			for (const { ok, notSent, ms } of second) {
				expect(ok).toBe(false);
				expect(ms).toBeLessThan(notSent ? 1_000 : 1_500);
			}
			const probes = second.filter(({ notSent }) => !notSent).length;
			expect(target.received).toHaveLength(MAX_OPEN + probes);
			expect(probes).toBeLessThanOrEqual(2);

			await sleep(HOLD_MS + 200 - (performance.now() - timedOutAt));
			const third = await wave();
			expect(third.filter(({ notSent }) => !notSent).length).toBeGreaterThan(
				MAX_OPEN / 2,
			);
		},
		20_000,
	);

	it("never calls a read 'not sent' once it was sent", async () => {
		const budgetMs = 3_000;
		const target = database("late start", () => 60_000);

		const answer = await send("late start", SELECT, { budgetMs });

		expect(target.received).toHaveLength(1);
		expect(answer).toMatchObject({ ok: false, notSent: false });
		expect(answer.ms).toBeLessThan(budgetMs - 300);
	});

	it.sequential("refuses at once when the line is full", async () => {
		const target = database("full", () => 250);
		const accepted = times(MAX_OPEN + MAX_WAITING, (index) =>
			send("full", insert(index)),
		);
		await vi.waitFor(() => expect(target.open).toBe(MAX_OPEN));
		await sleep(150);

		const late = await send("full", insert(999));

		expect(late).toMatchObject({ ok: false, notSent: true });
		expect(late.ms).toBeLessThan(200);
		expect((await Promise.all(accepted)).every(({ ok }) => ok)).toBe(true);
		expect(target.rows).toHaveLength(MAX_OPEN + MAX_WAITING);
	});

	it.sequential("refuses a statement whose time runs out in line", async () => {
		const target = database("late", () => 1_500);
		const running = times(MAX_OPEN, (index) => send("late", insert(index)));
		await vi.waitFor(() => expect(target.open).toBe(MAX_OPEN));

		const answer = await send("late", insert(99), { budgetMs: 1_500 });

		expect(answer).toMatchObject({ ok: false, notSent: true });
		expect(answer.ms).toBeGreaterThan(400);
		expect(answer.ms).toBeLessThan(1_000);
		await Promise.all(running);
		expect(target.received.join()).not.toContain("(99)");
	});

	it("lets a burst through in turns and applies every write once", async () => {
		const target = database("burst", () => 300);

		const answers = await Promise.all(
			times(100, (index) => send("burst", insert(index))),
		);

		expect(answers.filter(({ ok }) => !ok)).toEqual([]);
		expect(target.mostOpen).toBe(MAX_OPEN);
		expect(target.rows.map(Number).sort((a, b) => a - b)).toEqual(
			times(100, (index) => index),
		);
	});

	it("gives places back at once when the database cuts the connection", async () => {
		const target = database("restarted", (_sql, nth) =>
			nth <= MAX_OPEN ? "reset" : 0,
		);

		const answers = await Promise.all(
			times(MAX_OPEN, (index) => send("restarted", insert(index))),
		);

		// They may have been applied, so they are not sent again either.
		expect(answers.some(({ ok, notSent }) => ok || notSent)).toBe(false);
		expect(target.received).toHaveLength(MAX_OPEN);
		expect((await send("restarted", SELECT)).ok).toBe(true);
	});

	it("never sends the statement of a caller that left the line", async () => {
		const target = database("left", () => 800);
		const running = times(MAX_OPEN, (index) => send("left", insert(index)));
		await vi.waitFor(() => expect(target.open).toBe(MAX_OPEN));

		await expect(
			send("left", insert(99), { signal: AbortSignal.timeout(200) }),
		).rejects.toThrow();
		await Promise.all(running);
		await sleep(300);

		expect(target.received.join()).not.toContain("(99)");
		expect((await send("left", SELECT)).ok).toBe(true);
	});

	it.each([
		SELECT,
		{ method: "batch", statements: [{ query: "SELECT 1" }] },
		{ method: "exec", query: "CREATE TABLE a (x); CREATE TABLE b (x)" },
		{ method: "migrate", query: "CREATE TABLE a (x)" },
		{ method: "dump" },
		{ method: "prepare", query: "SELECT vector_extract(v) FROM t" },
	])("holds for every kind of request: %j", async (body) => {
		const id = `kind_${JSON.stringify(body)}`;
		const target = database(id, () => 1_500);
		const running = times(MAX_OPEN, (index) => send(id, insert(index)));
		await vi.waitFor(() => expect(target.open).toBe(MAX_OPEN));

		const refused = await send(id, body, { budgetMs: 1_000 });

		expect(refused).toMatchObject({ ok: false, notSent: true });
		expect(target.received).toHaveLength(MAX_OPEN);
		await Promise.all(running);
	});

	it("counts a batch as one statement", async () => {
		const target = database("batches", () => 300);

		const answers = await Promise.all(
			times(MAX_OPEN, () =>
				send("batches", {
					method: "batch",
					statements: times(20, (index) => ({ query: insert(index).query })),
				}),
			),
		);

		expect(answers.every(({ ok }) => ok)).toBe(true);
		expect(target.mostOpen).toBe(MAX_OPEN);
	});

	it("keeps half of the places free of deployments and the dashboard", async () => {
		const target = database("shared", (sql) =>
			sql.includes("INSERT") ? 1_000 : 0,
		);
		const background = times(20, (index) =>
			send("shared", insert(index), { budgetMs: 30_000 }),
		);
		await sleep(200);
		expect(target.open).toBe(MAX_OPEN / 2);

		const answer = await send("shared", SELECT);

		expect(answer.ok).toBe(true);
		expect(answer.ms).toBeLessThan(500);
		expect((await Promise.all(background)).every(({ ok }) => ok)).toBe(true);
	});

	it("sends a lost read again only while nothing else is silent", async () => {
		const budgetMs = 3_000;
		const lost = database("lost", (_sql, nth) => (nth === 1 ? 5_000 : 0));
		expect((await send("lost", SELECT, { budgetMs })).ok).toBe(true);
		expect(lost.received).toHaveLength(2);

		const stalled = database("stalled", () => 5_000);
		await Promise.all([
			send("stalled", insert(1), { budgetMs }),
			...times(5, () => send("stalled", SELECT, { budgetMs })),
		]);
		expect(stalled.received).toHaveLength(6);
	});

	it("does not send silent reads again when every place is taken", async () => {
		const target = database("silent", () => 5_000);

		await Promise.all(
			times(40, () => send("silent", SELECT, { budgetMs: 3_000 })),
		);

		expect(target.received).toHaveLength(MAX_OPEN);
	});

	it("samples query plans only while the database answers them", async () => {
		const target = database("plans", (sql) =>
			sql.includes("EXPLAIN") ? 5_000 : 0,
		);
		const db = workerDatabase("plans", 10_000);

		for (let index = 0; index < 5; index++) {
			await db.prepare("SELECT 1").run();
		}

		expect(
			target.received.filter((sql) => sql.includes("EXPLAIN")),
		).toHaveLength(1);
	});

	it("tells the worker whether a statement was sent", async () => {
		const target = database("worker", () => 3_000);
		const db = workerDatabase("worker", 1_500);
		const run = async (value: number) =>
			await db
				.prepare(insert(value).query)
				.run()
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);

		const sent = await Promise.all(times(MAX_OPEN, run));
		// One of the two finds out whether the database answers, the other waits.
		const [, refused] = await Promise.all([run(98), run(99)]);

		for (const failure of sent) {
			expect(failure).toMatchObject({
				name: "PloyServiceUnavailableError",
				status: 503,
				notSent: false,
			});
		}
		expect(refused).toMatchObject({
			name: "PloyServiceUnavailableError",
			status: 503,
			notSent: true,
		});
		expect(target.received).toHaveLength(MAX_OPEN + 1);
	});

	it("logs the start and the end of the refusals, not each of them", async () => {
		database("logged", () => 1_000);
		const answers = await Promise.all(
			times(200, (index) =>
				send("logged", { ...insert(index), organizationId: "org_1" }),
			),
		);
		const refused = answers.filter(({ notSent }) => notSent).length;
		expect(refused).toBeGreaterThan(50);

		await vi.waitFor(
			() => expect(lines(info, "logged")).toHaveLength(1),
			18_000,
		);
		expect(lines(info, "logged")[0]).toEqual([
			"DB statements accepted again",
			expect.objectContaining({ refused }),
		]);
		expect(lines(warn, "logged")).toEqual([
			[
				"DB statements refused",
				{
					databaseId: "logged",
					open: MAX_OPEN,
					unanswered: 0,
					waiting: MAX_WAITING,
					maxOpen: MAX_OPEN,
					maxWaiting: MAX_WAITING,
				},
			],
		]);
		expect(lines(error, "logged")).toEqual([]);
	});
});
