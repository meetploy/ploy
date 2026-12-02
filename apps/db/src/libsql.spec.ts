import { afterEach, describe, expect, it, vi } from "vitest";

import {
	LibsqlTimeoutError,
	createTimeoutFetch,
	executeBatch,
	executeStatement,
	extractErrorCode,
	isReadOnlyStatement,
	isRetryableLibsqlError,
	readHranaPipelineUsage,
	withLibsqlRetry,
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

const retryOptions = { timeoutMs: 1000, databaseId: "db_1" };

describe("isReadOnlyStatement", () => {
	it.each([
		"SELECT 1",
		"  select * from users",
		"EXPLAIN QUERY PLAN SELECT 1",
		"-- note\nSELECT 1",
		"/* note */ SELECT 1",
	])("treats %j as read-only", (query) => {
		expect(isReadOnlyStatement(query)).toBe(true);
	});

	it.each([
		"INSERT INTO t VALUES (1)",
		"WITH x AS (SELECT 1) DELETE FROM t",
		"PRAGMA user_version = 2",
		"SELECTED",
		"-- SELECT 1\nDELETE FROM t",
	])("treats %j as a write", (query) => {
		expect(isReadOnlyStatement(query)).toBe(false);
	});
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

describe("withLibsqlRetry", () => {
	it("retries a read once after a reset", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(fetchFailed("ECONNRESET"))
			.mockResolvedValueOnce("ok");

		await expect(
			withLibsqlRetry({ ...retryOptions, readOnly: true }, run),
		).resolves.toBe("ok");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("gives up after the second attempt", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(fetchFailed("ECONNRESET"));

		await expect(
			withLibsqlRetry({ ...retryOptions, readOnly: true }, run),
		).rejects.toThrow("fetch failed");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("does not retry a write after a reset", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(fetchFailed("ECONNRESET"));

		await expect(
			withLibsqlRetry({ ...retryOptions, readOnly: false }, run),
		).rejects.toThrow("fetch failed");
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("reports a body-read abort as a timeout", async () => {
		const abort = new DOMException("aborted", "TimeoutError");
		const run = vi.fn<() => Promise<string>>().mockRejectedValue(abort);

		const error = await withLibsqlRetry(
			{ ...retryOptions, readOnly: false },
			run,
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(LibsqlTimeoutError);
		expect(extractErrorCode(error)).toBe("ETIMEDOUT");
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

		const results = await executeBatch(placement, [
			{ query: "SELECT id FROM t" },
			{ query: "UPDATE t SET w = w + 1 WHERE id <= 10" },
		]);

		expect(results.map((result) => result.meta.rows_read)).toEqual([500, 11]);
		expect(results.map((result) => result.meta.rows_written)).toEqual([0, 20]);
	});

	it("falls back to rows returned when the server reports no usage", async () => {
		serveHrana(pipelineBody({ type: "execute", result: stmtResult([1, 2]) }));

		const result = await executeStatement(placement, "SELECT id FROM t");

		expect(result.meta.rows_read).toBe(2);
		expect(result.meta.rows_written).toBe(0);
	});
});
