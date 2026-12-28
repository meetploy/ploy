import { channel } from "node:diagnostics_channel";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";
import { planDbAttempts } from "@meetploy/shared";

import {
	LibsqlTimeoutError,
	createTimeoutFetch,
	executeBatch,
	executeStatement,
	extractErrorCode,
	isNotSentError,
	isReadOnlyStatement,
	isRetryableLibsqlError,
	readHranaPipelineUsage,
	runLibsqlRead,
	runLibsqlWrite,
	startDbDeadline,
	statementLimit,
} from "./libsql.js";

function fetchFailed(code: string): Error {
	return new TypeError("fetch failed", {
		cause: Object.assign(new Error(`read ${code}`), { code }),
	});
}

function serverError(status: number): Error {
	return Object.assign(
		new Error(`Server returned HTTP status ${status}`, {
			cause: Object.assign(new Error("HttpServerError"), { status }),
		}),
		{ code: "SERVER_ERROR" },
	);
}

const BUDGET_MS = 3_000;

function options(callerLeft = () => false) {
	return {
		databaseId: "db_1",
		deadline: startDbDeadline(BUDGET_MS, { requestId: "req_1", callerLeft }),
	};
}

function sqlError(): Error {
	return new Error("UNIQUE constraint failed", {
		cause: Object.assign(new Error("UNIQUE constraint failed"), {
			name: "ResponseError",
			code: "SQLITE_CONSTRAINT",
		}),
	});
}

/** Never answers; fails the way an aborted request does. */
async function stall(timeoutMs: number, cancel?: AbortSignal): Promise<never> {
	await sleep(timeoutMs, undefined, { signal: cancel });
	throw new DOMException("aborted", "TimeoutError");
}

describe("isReadOnlyStatement", () => {
	it.each([
		"SELECT 1",
		"  select * from users",
		"EXPLAIN QUERY PLAN SELECT 1",
		"-- note\nSELECT 1",
		"/* note */ SELECT 1",
		"/* a */ -- b\n/* c **/ SELECT /* d */ 1",
		"/* INSERT INTO t */ SELECT 1",
		"\t\r\n SeLeCt\n* FROM t;",
		"SELECT 1 ;\n; ",
		"/* a */ explain\n select 1",
		"SELECT \"delete\", [update], replace(name, 'a', 'b') FROM t",
	])("treats %j as read-only", (query) => {
		expect(isReadOnlyStatement(query)).toBe(true);
	});

	it.each([
		"INSERT INTO t VALUES (1)",
		"WITH x AS (SELECT 1) DELETE FROM t",
		"PRAGMA user_version = 2",
		"SELECTED",
		"-- SELECT 1\nDELETE FROM t",
		"/* a */ INSERT INTO t (x) /* b */ SELECT 1",
		"/* a */ DELETE FROM t WHERE id IN (/* b */ SELECT 1)",
		"/* a */ WITH c AS (/* b */ SELECT 1) INSERT INTO t SELECT * FROM c",
		"/* a */ UPDATE t SET x = (/* b */ SELECT 1)",
		"/* a **/ INSERT INTO t /* b */ SELECT 1",
		"/*/ SELECT 1 */ DELETE FROM t",
		"/* -- */ DELETE FROM t -- */ SELECT 1",
		"-- /*\nDELETE FROM t /* */ -- */\nSELECT 1",
		"--\rSELECT 1\nDELETE FROM t",
		"\n\t iNsErT\nINTO t SELECT 1",
		"INSERT INTO t VALUES (1) RETURNING id",
		"/* a */ UPDATE t SET x = 1 RETURNING /* b */ x",
		"REPLACE INTO t SELECT 1",
		"WITH c AS (SELECT 1) SELECT * FROM c",
		"/* a */ PRAGMA journal_mode = /* b */ WAL",
		"PRAGMA table_info(t)",
		"VALUES (1)",
		"SELECT 1; DELETE FROM t",
		"SELECT 1 /* ; */; /* a */ INSERT INTO t /* b */ SELECT 1",
		"SELECT 'a''; DELETE FROM t; --' ; DELETE FROM t",
		"; DELETE FROM t; SELECT 1",
		"SELECT 1; SELECT 2",
		"SELECT 1; -- done",
		"SELECT ';'",
		"SELECT $a(') ; DELETE FROM t --'",
		"(SELECT 1)",
		"EXPLAIN DELETE FROM t",
		"EXPLAIN PRAGMA user_version = 3",
		"EXPLAIN SELECT 1; DELETE FROM t",
		"",
		"-- only a note",
		"/* never closed SELECT 1",
	])("treats %j as a write", (query) => {
		expect(isReadOnlyStatement(query)).toBe(false);
	});

	it.each(["/* a */ ", "-- a\n", "/***/\n", " \t\n"])(
		"classifies a statement behind a long run of %j",
		(filler) => {
			const start = performance.now();
			expect(isReadOnlyStatement(`${filler.repeat(20_000)}SELECT 1`)).toBe(
				true,
			);
			expect(isReadOnlyStatement(`${filler.repeat(20_000)}DELETE FROM t`)).toBe(
				false,
			);
			expect(performance.now() - start).toBeLessThan(1_000);
		},
	);
});

describe("isRetryableLibsqlError", () => {
	it("retries connect failures for writes", () => {
		expect(
			isRetryableLibsqlError(fetchFailed("UND_ERR_CONNECT_TIMEOUT"), false),
		).toBe(true);
	});

	it("retries resets, timeouts and gateway errors only for reads", () => {
		for (const error of [
			fetchFailed("ECONNRESET"),
			new LibsqlTimeoutError(1000),
			serverError(502),
		]) {
			expect(isRetryableLibsqlError(error, true)).toBe(true);
			expect(isRetryableLibsqlError(error, false)).toBe(false);
		}
	});

	it("does not retry SQL or not-found errors", () => {
		const sqlError = Object.assign(new Error("no such table"), {
			code: "SQLITE_ERROR",
		});
		expect(isRetryableLibsqlError(sqlError, true)).toBe(false);
		expect(isRetryableLibsqlError(serverError(404), true)).toBe(false);
	});
});

describe("runLibsqlRead", () => {
	const { answerWithinMs, readAttemptMs } = planDbAttempts(BUDGET_MS);

	it("retries a read once after a reset", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(fetchFailed("ECONNRESET"))
			.mockResolvedValueOnce("ok");

		await expect(runLibsqlRead(options(), run)).resolves.toBe("ok");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("gives up after the second attempt", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(fetchFailed("ECONNRESET"));

		await expect(runLibsqlRead(options(), run)).rejects.toThrow("fetch failed");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("does not retry an SQL error", async () => {
		const run = vi.fn<() => Promise<string>>().mockRejectedValue(sqlError());

		await expect(runLibsqlRead(options(), run)).rejects.toThrow("UNIQUE");
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("sends a silent read again and cancels the silent one", async () => {
		let cancelled = false;
		const run = vi
			.fn<(timeoutMs: number, cancel?: AbortSignal) => Promise<string>>()
			.mockImplementationOnce(async (timeoutMs, cancel) => {
				cancel?.addEventListener("abort", () => (cancelled = true));
				return await stall(timeoutMs, cancel);
			})
			.mockResolvedValueOnce("ok");

		const start = performance.now();
		await expect(runLibsqlRead(options(), run)).resolves.toBe("ok");
		expect(performance.now() - start).toBeLessThan(readAttemptMs + 400);
		expect(run).toHaveBeenCalledTimes(2);
		expect(cancelled).toBe(true);
	});

	it("sends nothing more once the caller has left", async () => {
		const silent = vi
			.fn<(timeoutMs: number, cancel?: AbortSignal) => Promise<string>>()
			.mockImplementation(
				async () => await sleep(readAttemptMs + 300, "late answer"),
			);
		await expect(
			runLibsqlRead(
				options(() => true),
				silent,
			),
		).resolves.toBe("late answer");
		expect(silent).toHaveBeenCalledTimes(1);

		const failing = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(fetchFailed("ECONNRESET"));
		await expect(
			runLibsqlRead(
				options(() => true),
				failing,
			),
		).rejects.toThrow("fetch failed");
		expect(failing).toHaveBeenCalledTimes(1);
	});

	it("still takes the first answer when the read was only slow", async () => {
		const run = vi
			.fn<(timeoutMs: number, cancel?: AbortSignal) => Promise<string>>()
			.mockImplementationOnce(
				async () => await sleep(readAttemptMs + 300, "slow"),
			)
			.mockImplementationOnce(stall);

		await expect(runLibsqlRead(options(), run)).resolves.toBe("slow");
	});

	it("does not say 'not sent' when no time is left for the second attempt", async () => {
		// The first attempt ends a moment after the time for the answer is up.
		const run = vi.fn<(timeoutMs: number) => Promise<string>>(
			async (timeoutMs) => {
				await sleep(timeoutMs + 50);
				throw new DOMException("aborted", "TimeoutError");
			},
		);
		const deadline = startDbDeadline(BUDGET_MS, {
			startedAt: performance.now() - (answerWithinMs - readAttemptMs),
		});

		const error = await runLibsqlRead(
			{ databaseId: "db_late", deadline },
			run,
		).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(LibsqlTimeoutError);
		expect(isNotSentError(error)).toBe(false);
		expect(run).toHaveBeenCalledTimes(1);
	});

	describe("at the limit of unanswered statements", () => {
		/** Leaves room for one more statement, and returns one of the others. */
		const almostExhaust = (databaseId: string) => {
			const ends = Array.from({ length: 99 }, () =>
				statementLimit.openNow(databaseId),
			);
			return ends[0];
		};

		it("sends a silent read again after the next answer", async () => {
			const end = almostExhaust("db_back");
			const run = vi
				.fn<(timeoutMs: number, cancel?: AbortSignal) => Promise<string>>()
				.mockImplementationOnce(stall)
				.mockResolvedValueOnce("ok");
			const read = runLibsqlRead({ ...options(), databaseId: "db_back" }, run);

			await sleep(readAttemptMs + 300);
			expect(run).toHaveBeenCalledTimes(1);
			end?.("answered");
			await expect(read).resolves.toBe("ok");
			expect(run).toHaveBeenCalledTimes(2);
		});

		it("does not send it again when it is the one that is answered", async () => {
			almostExhaust("db_slow");
			const run = vi.fn<() => Promise<string>>(
				async () => await sleep(readAttemptMs + 300, "slow"),
			);

			await expect(
				runLibsqlRead({ ...options(), databaseId: "db_slow" }, run),
			).resolves.toBe("slow");
			expect(run).toHaveBeenCalledTimes(1);
		});

		it("still sends it again when a gateway gives up on the first one", async () => {
			const end = almostExhaust("db_gateway");
			const run = vi
				.fn<() => Promise<string>>()
				.mockImplementationOnce(async () => {
					await sleep(readAttemptMs + 200);
					throw serverError(504);
				})
				.mockResolvedValueOnce("ok");
			const read = runLibsqlRead(
				{ ...options(), databaseId: "db_gateway" },
				run,
			);
			read.catch(() => undefined);

			await sleep(readAttemptMs + 400);
			expect(run).toHaveBeenCalledTimes(1);
			end?.("answered");
			await expect(read).resolves.toBe("ok");
			expect(run).toHaveBeenCalledTimes(2);
		});

		it("falls back to the first attempt when no answer comes", async () => {
			almostExhaust("db_silent");
			const run = vi.fn(stall);

			await expect(
				runLibsqlRead({ ...options(), databaseId: "db_silent" }, run),
			).rejects.toBeInstanceOf(LibsqlTimeoutError);
			expect(run).toHaveBeenCalledTimes(1);
		});
	});

	it("answers inside the caller's budget when both attempts stall", async () => {
		const run = vi.fn(stall);

		const start = performance.now();
		await expect(runLibsqlRead(options(), run)).rejects.toBeInstanceOf(
			LibsqlTimeoutError,
		);
		expect(performance.now() - start).toBeLessThan(BUDGET_MS);
		expect(performance.now() - start).toBeGreaterThan(answerWithinMs - 100);
		expect(run).toHaveBeenCalledTimes(2);
	});
});

describe("runLibsqlWrite", () => {
	const warn = vi.spyOn(logger, "warn");

	beforeEach(() => {
		warn.mockClear();
	});

	it("does not retry a write after a reset, and says it may have committed", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(fetchFailed("ECONNRESET"));

		await expect(runLibsqlWrite(options(), run)).rejects.toThrow(
			"fetch failed",
		);
		expect(run).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			"DB write stalled",
			expect.objectContaining({
				databaseId: "db_1",
				request_id: "req_1",
				outcome: "unknown",
				mayHaveCommitted: true,
				errorCode: "ECONNRESET",
			}),
		);
	});

	it("gives a stalled write the whole budget and sends it once", async () => {
		const run = vi.fn(stall);

		const error = await runLibsqlWrite(options(), run).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(LibsqlTimeoutError);
		expect(String(error)).toContain("may have been applied");
		expect(extractErrorCode(error)).toBe("ETIMEDOUT");
		expect(run).toHaveBeenCalledTimes(1);

		const [message, fields] = warn.mock.calls[0];
		expect(message).toBe("DB write stalled");
		expect(fields).toMatchObject({
			budgetMs: BUDGET_MS,
			outcome: "unknown",
			mayHaveCommitted: true,
		});
		const { durationMs } = fields as { durationMs: number };
		expect(durationMs).toBeGreaterThan(2_000);
		expect(durationMs).toBeLessThan(BUDGET_MS);
	});

	it("retries a write that never reached the server", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(fetchFailed("ECONNREFUSED"))
			.mockResolvedValueOnce("ok");

		await expect(runLibsqlWrite(options(), run)).resolves.toBe("ok");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("never sends a write whose time is already up", async () => {
		const run = vi.fn<() => Promise<string>>().mockResolvedValue("ok");

		await expect(
			runLibsqlWrite(
				{
					databaseId: "db_1",
					deadline: startDbDeadline(BUDGET_MS, {
						startedAt: performance.now() - BUDGET_MS,
					}),
				},
				run,
			),
		).rejects.toThrow("before it was sent");
		expect(run).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			"DB write stalled",
			expect.objectContaining({ outcome: "not_sent", mayHaveCommitted: false }),
		);
	});

	it("logs a write that committed after its caller hung up", async () => {
		await expect(
			runLibsqlWrite(
				options(() => true),
				async () => "ok",
			),
		).resolves.toBe("ok");
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			"DB write abandoned",
			expect.objectContaining({
				databaseId: "db_1",
				outcome: "committed",
				mayHaveCommitted: true,
			}),
		);
	});

	it("stays quiet about writes the server answered", async () => {
		await runLibsqlWrite(options(), async () => "ok");
		await expect(
			runLibsqlWrite(options(), async () => {
				throw sqlError();
			}),
		).rejects.toThrow("UNIQUE");
		expect(warn).not.toHaveBeenCalled();
	});
});

describe("createTimeoutFetch", () => {
	it("aborts a stalled request with ETIMEDOUT", async () => {
		const stalled: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new Error("aborted", { cause: init.signal?.reason })),
				);
			});

		const error = await createTimeoutFetch(
			20,
			stalled,
		)(new Request("https://db.example/v2/pipeline", { method: "POST" })).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(LibsqlTimeoutError);
		expect(extractErrorCode(error)).toBe("ETIMEDOUT");
	});

	it("passes through responses that arrive in time", async () => {
		const response = new Response("ok");
		const fast: typeof fetch = () => Promise.resolve(response);

		await expect(
			createTimeoutFetch(1000, fast)("https://db.example/v2/pipeline"),
		).resolves.toBe(response);
	});
});

const placement = {
	databaseId: "db_1",
	storageGroupId: "group_1",
	url: "https://db.example",
};

function stmtResult(
	rows: number[],
	usage?: { rows_read: number; rows_written: number; ms: number },
) {
	return {
		cols: [{ name: "id", decltype: "INTEGER" }],
		rows: rows.map((id) => [{ type: "integer", value: String(id) }]),
		affected_row_count: 0,
		last_insert_rowid: null,
		...(usage
			? {
					rows_read: usage.rows_read,
					rows_written: usage.rows_written,
					query_duration_ms: usage.ms,
				}
			: {}),
	};
}

const writeResult = {
	cols: [],
	rows: [],
	affected_row_count: 10,
	last_insert_rowid: null,
	rows_read: 11,
	rows_written: 20,
	query_duration_ms: 24.2,
};

function pipelineBody(...responses: unknown[]) {
	return {
		baton: null,
		base_url: null,
		results: [
			...responses.map((response) => ({ type: "ok", response })),
			{ type: "ok", response: { type: "close" } },
		],
	};
}

// Answers each statement request with the next given result and every other
// request (close, store_sql, ...) with a bare acknowledgement.
function serveHrana(body: ReturnType<typeof pipelineBody>) {
	const answers = body.results.slice(0, -1);
	const pipeline = vi.fn<typeof fetch>(async (input) => {
		const { requests } = (await (input as Request).json()) as {
			requests: Array<{ type: string }>;
		};
		let next = 0;
		return Response.json({
			...body,
			results: requests.map((request) =>
				request.type === "execute" || request.type === "batch"
					? answers[next++]
					: { type: "ok", response: { type: request.type } },
			),
		});
	});
	vi.stubGlobal("fetch", pipeline);
	return pipeline;
}

describe("readHranaPipelineUsage", () => {
	it("reads usage from execute results and every batch step", () => {
		const body = pipelineBody(
			{
				type: "execute",
				result: stmtResult([1], { rows_read: 100, rows_written: 0, ms: 0.2 }),
			},
			{
				type: "batch",
				result: { step_results: [writeResult, null], step_errors: [] },
			},
		);

		expect(readHranaPipelineUsage(body)).toEqual([
			{ rowsRead: 100, rowsWritten: 0, durationMs: 0.2 },
			{ rowsRead: 11, rowsWritten: 20, durationMs: 24.2 },
			undefined,
		]);
	});

	it("yields undefined for servers that do not report usage", () => {
		expect(
			readHranaPipelineUsage(
				pipelineBody({ type: "execute", result: stmtResult([1]) }),
			),
		).toEqual([undefined]);
		expect(readHranaPipelineUsage({ error: "nope" })).toEqual([]);
	});
});

describe("Turso usage metering", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("meters rows scanned rather than rows returned", async () => {
		const pipeline = serveHrana(
			pipelineBody({
				type: "execute",
				result: stmtResult([5], {
					rows_read: 100_000,
					rows_written: 0,
					ms: 3.5,
				}),
			}),
		);

		const result = await executeStatement(
			placement,
			"SELECT id FROM t WHERE w = ?",
			[5],
			startDbDeadline(BUDGET_MS),
		);

		expect(pipeline).toHaveBeenCalledOnce();
		expect(result.results).toEqual([{ id: 5 }]);
		expect(result.meta).toMatchObject({
			rows_read: 100_000,
			rows_written: 0,
			duration: 3.5,
		});
	});

	it("meters index writes and keeps changes as the affected rows", async () => {
		serveHrana(pipelineBody({ type: "execute", result: writeResult }));

		const result = await executeStatement(
			placement,
			"UPDATE t SET w = w + 1 WHERE id <= 10",
			[],
			startDbDeadline(BUDGET_MS),
		);

		expect(result.meta).toMatchObject({
			rows_read: 11,
			rows_written: 20,
			changes: 10,
			changed_db: true,
		});
	});

	it("maps batch steps past BEGIN to their statements", async () => {
		const begin = { ...writeResult, affected_row_count: 0, rows_read: 0 };
		serveHrana(
			pipelineBody({
				type: "batch",
				result: {
					step_results: [
						{ ...begin, rows_written: 0 },
						stmtResult([1, 2], { rows_read: 500, rows_written: 0, ms: 1 }),
						writeResult,
						{ ...begin, rows_written: 0 },
						null,
					],
					step_errors: [null, null, null, null, null],
				},
			}),
		);

		const results = await executeBatch(
			placement,
			[
				{ query: "SELECT id FROM t" },
				{ query: "UPDATE t SET w = w + 1 WHERE id <= 10" },
			],
			startDbDeadline(BUDGET_MS),
		);

		expect(results.map((result) => result.meta.rows_read)).toEqual([500, 11]);
		expect(results.map((result) => result.meta.rows_written)).toEqual([0, 20]);
	});

	it("falls back to rows returned when the server reports no usage", async () => {
		serveHrana(pipelineBody({ type: "execute", result: stmtResult([1, 2]) }));

		const result = await executeStatement(
			placement,
			"SELECT id FROM t",
			[],
			startDbDeadline(BUDGET_MS),
		);

		expect(result.meta.rows_read).toBe(2);
		expect(result.meta.rows_written).toBe(0);
	});
});

describe("a fetch that does not report what it sends", () => {
	it("is never taken for one that has sent nothing", async () => {
		const created = channel("undici:request:create");
		const silentFetch: typeof fetch = async (_input, init) => {
			created.publish({ request: {} });
			return await new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(new Error("aborted"));
				});
			});
		};
		const error = await createTimeoutFetch(
			50,
			silentFetch,
		)("https://db.example/v2/pipeline").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(LibsqlTimeoutError);
		expect(isNotSentError(error)).toBe(false);
	});
});
