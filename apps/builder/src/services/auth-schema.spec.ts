import { afterEach, describe, expect, test, vi } from "vitest";

import { AUTH_SCHEMA_SQL, initializeAuthSchema } from "./auth-schema.js";

vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));

const COLUMN_UPGRADE_QUERIES = [
	"SELECT name FROM pragma_table_info('ploy_users')",
	"ALTER TABLE ploy_users ADD COLUMN screening_exempt INTEGER NOT NULL DEFAULT 0;",
	"SELECT name FROM pragma_table_info('ploy_identities')",
	"ALTER TABLE ploy_identities ADD COLUMN access_token TEXT;",
	"ALTER TABLE ploy_identities ADD COLUMN refresh_token TEXT;",
	"ALTER TABLE ploy_identities ADD COLUMN token_expires_at TEXT;",
	"ALTER TABLE ploy_identities ADD COLUMN scopes TEXT;",
	"ALTER TABLE ploy_identities ADD COLUMN token_client_id TEXT;",
	"SELECT name FROM pragma_table_info('ploy_sessions')",
	"ALTER TABLE ploy_sessions ADD COLUMN transport TEXT NOT NULL DEFAULT 'cookie';",
];

function ok() {
	return Response.json({ success: true, results: [], meta: {} });
}

function namespaceNotReady() {
	// apps/db wraps libSQL's data-plane 404 in its own HTTP 500 error envelope.
	return Response.json(
		{
			success: false,
			error:
				"SERVER_ERROR: Server returned HTTP status 404: Namespace not found",
			errorCode: "internal",
		},
		{ status: 500 },
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("auth namespace readiness", () => {
	test("probes through a transient namespace 404 before executing schema once", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(namespaceNotReady())
			.mockImplementation(async () => ok());
		vi.stubGlobal("fetch", fetchMock);
		const setup = initializeAuthSchema("new-db", "http://db.test");
		const assertion = expect(setup).resolves.toBeUndefined();
		await vi.runAllTimersAsync();
		await assertion;
		const payloads = fetchMock.mock.calls.map((call) =>
			JSON.parse(call[1].body),
		);
		expect(payloads.map((p) => p.query)).toEqual([
			"SELECT 1",
			"SELECT 1",
			AUTH_SCHEMA_SQL,
			...COLUMN_UPGRADE_QUERIES,
		]);
	});

	test("adds only the columns an existing database lacks", async () => {
		const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
			const { query } = JSON.parse(init.body) as { query: string };
			return Response.json({
				success: true,
				results: query.includes("pragma_table_info")
					? [{ name: "id" }, { name: "access_token" }, { name: "scopes" }]
					: [],
				meta: {},
			});
		});
		vi.stubGlobal("fetch", fetchMock);
		await initializeAuthSchema("db", "http://db.test");
		expect(
			fetchMock.mock.calls
				.map((call) => (JSON.parse(call[1].body) as { query: string }).query)
				.filter((query) => query.startsWith("ALTER")),
		).toEqual([
			"ALTER TABLE ploy_users ADD COLUMN screening_exempt INTEGER NOT NULL DEFAULT 0;",
			"ALTER TABLE ploy_identities ADD COLUMN refresh_token TEXT;",
			"ALTER TABLE ploy_identities ADD COLUMN token_expires_at TEXT;",
			"ALTER TABLE ploy_identities ADD COLUMN token_client_id TEXT;",
			"ALTER TABLE ploy_sessions ADD COLUMN transport TEXT NOT NULL DEFAULT 'cookie';",
		]);
	});

	test.each([
		[404, "Not Found"],
		[401, "Unauthorized"],
		[500, "SQLITE_ERROR: syntax error"],
		[500, "SERVER_ERROR: Server returned HTTP status 404: bad endpoint"],
		[500, "SERVER_ERROR: Server returned HTTP status 404"],
		[500, "Turso API request failed for /v1/organizations/org/databases: 404"],
	])("does not retry unrelated HTTP %s errors", async (status, error) => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(Response.json({ error }, { status }));
		vi.stubGlobal("fetch", fetchMock);
		await expect(
			initializeAuthSchema("db", "http://wrong.test"),
		).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("does not swallow a SQL failure returned with HTTP 200", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(ok())
			.mockResolvedValueOnce(
				Response.json({
					success: false,
					error: "SQLITE_ERROR: invalid schema",
				}),
			);
		vi.stubGlobal("fetch", fetchMock);
		await expect(initializeAuthSchema("db", "http://db.test")).rejects.toThrow(
			"SQLITE_ERROR",
		);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
	});

	test("network failures fail fast rather than retrying SQL", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValue(new Error("connection refused"));
		vi.stubGlobal("fetch", fetchMock);
		await expect(initializeAuthSchema("db", "http://db.test")).rejects.toThrow(
			"connection refused",
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("bounds readiness attempts and propagates exhaustion", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockImplementation(async () => namespaceNotReady());
		vi.stubGlobal("fetch", fetchMock);
		const assertion = expect(
			initializeAuthSchema("db", "http://db.test"),
		).rejects.toThrow(/404/);
		await vi.runAllTimersAsync();
		await assertion;
		expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
		expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(8);
		expect(
			fetchMock.mock.calls.every(
				(call) => JSON.parse(call[1].body).query === "SELECT 1",
			),
		).toBe(true);
	});

	test("does not retry schema SQL, and retries interrupted initialization on redeploy", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(ok())
			.mockResolvedValueOnce(namespaceNotReady())
			.mockImplementation(async () => ok());
		vi.stubGlobal("fetch", fetchMock);
		await expect(initializeAuthSchema("db", "http://db.test")).rejects.toThrow(
			/404/,
		);
		await expect(
			initializeAuthSchema("db", "http://db.test"),
		).resolves.toBeUndefined();
		expect(
			fetchMock.mock.calls.map((call) => JSON.parse(call[1].body).query),
		).toEqual([
			"SELECT 1",
			AUTH_SCHEMA_SQL,
			"SELECT 1",
			AUTH_SCHEMA_SQL,
			...COLUMN_UPGRADE_QUERIES,
		]);
	});
});
