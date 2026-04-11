import { afterEach, describe, expect, test, vi } from "vitest";

import { executeStatement, splitSqlStatements, toDbResult } from "./libsql.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("splitSqlStatements", () => {
	test("splits multiple statements", () => {
		expect(
			splitSqlStatements(
				"create table test (id integer primary key); insert into test values (1);",
			),
		).toEqual([
			"create table test (id integer primary key)",
			"insert into test values (1)",
		]);
	});

	test("ignores semicolons inside strings and comments", () => {
		expect(
			splitSqlStatements(`
				-- first statement;
				insert into test values ('semi;colon');
				/* block; comment; */
				insert into test values ("semi;colon");
			`),
		).toEqual([
			"-- first statement;\n\t\t\t\tinsert into test values ('semi;colon')",
			"/* block; comment; */\n\t\t\t\tinsert into test values (\"semi;colon\")",
		]);
	});
});

describe("toDbResult", () => {
	test("uses affected_row_count for rows_written", () => {
		expect(
			toDbResult({
				cols: [],
				rows: [],
				affected_row_count: 1,
				last_insert_rowid: "42",
				replication_index: null,
				rows_read: 0,
				rows_written: 3,
				query_duration_ms: 2,
			}),
		).toEqual({
			results: [],
			success: true,
			meta: {
				duration: 2,
				rows_read: 0,
				rows_written: 1,
			},
		});
	});
});

describe("executeStatement", () => {
	test("prefers replicas for read traffic", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					result: {
						cols: [{ name: "value", decltype: "INTEGER" }],
						rows: [[{ type: "integer", value: "1" }]],
						affected_row_count: 0,
						last_insert_rowid: null,
						replication_index: null,
						rows_read: 1,
						rows_written: 0,
						query_duration_ms: 1,
					},
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		await executeStatement(
			{
				databaseId: "db-read",
				namespace: "db-read",
				storageGroupId: "group-read",
				primaryReplica: { httpUrl: "http://primary" },
				replicas: [{ httpUrl: "http://replica-1" }, { httpUrl: "http://replica-2" }],
			},
			"SELECT 1 AS value",
			[],
			{ preference: "read" },
		);

		expect(fetchMock.mock.calls[0]?.[0]).toBe("http://replica-1/v1/execute");
	});

	test("fails over read traffic across replicas and then primary", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("replica-1 down", { status: 500 }))
			.mockResolvedValueOnce(new Response("replica-2 down", { status: 500 }))
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						result: {
							cols: [{ name: "value", decltype: "INTEGER" }],
							rows: [[{ type: "integer", value: "1" }]],
							affected_row_count: 0,
							last_insert_rowid: null,
							replication_index: null,
							rows_read: 1,
							rows_written: 0,
							query_duration_ms: 1,
						},
					}),
					{ status: 200 },
				),
			);
		vi.stubGlobal("fetch", fetchMock);

		await executeStatement(
			{
				databaseId: "db-read-failover",
				namespace: "db-read-failover",
				storageGroupId: "group-read-failover",
				primaryReplica: { httpUrl: "http://primary" },
				replicas: [{ httpUrl: "http://replica-1" }, { httpUrl: "http://replica-2" }],
			},
			"SELECT 1 AS value",
			[],
			{ preference: "read" },
		);

		expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
			"http://replica-1/v1/execute",
			"http://replica-2/v1/execute",
			"http://primary/v1/execute",
		]);
	});

	test("keeps writes pinned to the primary endpoint", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						result: {
							cols: [],
							rows: [],
							affected_row_count: 1,
							last_insert_rowid: "1",
							replication_index: null,
							rows_read: 0,
							rows_written: 1,
							query_duration_ms: 1,
						},
					}),
					{ status: 200 },
				),
			);
		vi.stubGlobal("fetch", fetchMock);

		await executeStatement(
			{
				databaseId: "db-write-primary",
				namespace: "db-write-primary",
				storageGroupId: "group-write-primary",
				primaryReplica: { httpUrl: "http://primary" },
				replicas: [{ httpUrl: "http://replica-1" }, { httpUrl: "http://replica-2" }],
			},
			"INSERT INTO users (name) VALUES ('A')",
		);

		expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
			"http://primary/v1/execute",
		]);
	});

	test("does not retry writes against replica endpoints", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("primary down", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			executeStatement(
				{
					databaseId: "db-write-no-failover",
					namespace: "db-write-no-failover",
					storageGroupId: "group-write-no-failover",
					primaryReplica: { httpUrl: "http://primary" },
					replicas: [
						{ httpUrl: "http://replica-1" },
						{ httpUrl: "http://replica-2" },
					],
				},
				"INSERT INTO users (name) VALUES ('A')",
			),
		).rejects.toThrow(/libSQL execute failed across http:\/\/primary/);

		expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
			"http://primary/v1/execute",
		]);
	});

	test("sends bearer auth without a namespace for Turso requests", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					result: {
						cols: [{ name: "value", decltype: "INTEGER" }],
						rows: [[{ type: "integer", value: "1" }]],
						affected_row_count: 0,
						last_insert_rowid: null,
						replication_index: null,
						rows_read: 1,
						rows_written: 0,
						query_duration_ms: 1,
					},
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		await executeStatement(
			{
				databaseId: "db-turso",
				storageGroupId: "group-turso",
				primaryReplica: {
					httpUrl: "https://db-turso.turso.io",
					authToken: "group-token",
				},
				replicas: [],
			},
			"SELECT 1 AS value",
			[],
			{ preference: "write" },
		);

		expect(fetchMock).toHaveBeenCalledWith(
			"https://db-turso.turso.io/v1/execute",
			expect.objectContaining({
				headers: expect.objectContaining({
					Authorization: "Bearer group-token",
				}),
			}),
		);
		expect(
			(fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> })
				.headers,
		).not.toHaveProperty("x-namespace");
	});
});
