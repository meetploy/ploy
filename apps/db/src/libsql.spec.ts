import { describe, expect, it, vi } from "vitest";

import {
	LibsqlTimeoutError,
	createTimeoutFetch,
	extractErrorCode,
	isReadOnlyStatement,
	isRetryableLibsqlError,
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
