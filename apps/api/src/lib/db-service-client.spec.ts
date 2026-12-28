import { afterEach, describe, expect, test, vi } from "vitest";

import {
	deleteDatabaseStorage,
	getDbServiceBaseUrls,
	getDbTransportErrorDetails,
	postToDbService,
} from "./db-service-client.js";

describe("db-service-client", () => {
	const originalDbUrl = process.env.DB_URL;

	afterEach(() => {
		process.env.DB_URL = originalDbUrl;
		vi.restoreAllMocks();
	});

	test("uses the configured DB_URL when present", () => {
		process.env.DB_URL = "http://custom-db:8080";

		expect(getDbServiceBaseUrls()).toEqual(["http://custom-db:8080"]);
	});

	test("falls back to both unified and split DB service defaults", () => {
		delete process.env.DB_URL;

		expect(getDbServiceBaseUrls()).toEqual([
			"http://localhost:4004",
			"http://db:80",
		]);
	});

	test("includes the underlying fetch cause in transport error details", () => {
		const error = new Error("fetch failed", {
			cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4004"), {
				code: "ECONNREFUSED",
			}),
		});

		expect(getDbTransportErrorDetails(error)).toEqual({
			message: "fetch failed",
			cause: "connect ECONNREFUSED 127.0.0.1:4004",
			code: "ECONNREFUSED",
		});
	});

	test("retries the split-network DB service default when localhost transport fails", async () => {
		delete process.env.DB_URL;
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(
				new Error("fetch failed", {
					cause: Object.assign(
						new Error("connect ECONNREFUSED 127.0.0.1:4004"),
						{
							code: "ECONNREFUSED",
						},
					),
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ success: true, results: [] }), {
					status: 200,
					headers: {
						"Content-Type": "application/json",
					},
				}),
			);

		vi.stubGlobal("fetch", fetchMock);

		const response = await postToDbService(
			{
				databaseId: "db_123",
				method: "prepare",
				query: "SELECT 1",
			},
			{
				databaseId: "db_123",
				method: "prepare",
				operation: "test query",
				query: "SELECT 1",
			},
		);

		expect(response.ok).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:4004/");
		expect(fetchMock.mock.calls[1]?.[0]).toBe("http://db:80/");
	});

	test("sends its timeout as the budget and never repeats a timed-out request", async () => {
		delete process.env.DB_URL;
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			postToDbService(
				{ databaseId: "db_123", method: "prepare", query: "DELETE FROM t" },
				{ databaseId: "db_123", method: "prepare", operation: "test write" },
			),
		).rejects.toThrow("timed out");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(
			new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get(
				"X-Ploy-Db-Budget-Ms",
			),
		).toBe("30000");
	});

	test("deletes database storage through the DB service", async () => {
		process.env.DB_URL = "http://custom-db:8080/";
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ success: true }), { status: 200 }),
			);
		vi.stubGlobal("fetch", fetchMock);

		await deleteDatabaseStorage("db_123");

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			"http://custom-db:8080/databases/db_123",
		);
		expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("DELETE");
	});

	test("fails without trying other URLs when the DB service rejects the deletion", async () => {
		delete process.env.DB_URL;
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ success: false, error: "Turso API down" }),
					{ status: 500 },
				),
			);
		vi.stubGlobal("fetch", fetchMock);

		await expect(deleteDatabaseStorage("db_123")).rejects.toThrow(
			"DB service failed to delete storage for database db_123: Turso API down",
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});
