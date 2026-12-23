import { afterEach, expect, test, vi } from "vitest";

import { execDatabaseQuery } from "./db-service.js";

vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), error: vi.fn() },
}));

afterEach(() => vi.unstubAllGlobals());

test("migration requests use a dedicated operation, never ordinary transactional exec", async () => {
	const fetch = vi
		.fn()
		.mockImplementation(async () => Response.json({ success: true }));
	vi.stubGlobal("fetch", fetch);
	await execDatabaseQuery(
		{ databaseId: "isolated", query: "SELECT 1", migration: true },
		"http://db.test",
	);
	expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
		databaseId: "isolated",
		query: "SELECT 1",
		method: "migrate",
	});
	await execDatabaseQuery(
		{ databaseId: "isolated", query: "SELECT 1" },
		"http://db.test",
	);
	expect(JSON.parse(fetch.mock.calls[1][1].body).method).toBe("exec");
	for (const [, init] of fetch.mock.calls) {
		expect(init.headers["X-Ploy-Db-Budget-Ms"]).toBe("300000");
	}
});

test("fails closed against older DB services instead of falling back to exec", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValue(new Response("Unknown method", { status: 400 }));
	vi.stubGlobal("fetch", fetch);
	await expect(
		execDatabaseQuery(
			{ databaseId: "isolated", query: "DROP TABLE user", migration: true },
			"http://db.test",
		),
	).rejects.toThrow("HTTP 400");
	expect(fetch).toHaveBeenCalledTimes(1);
});

test("the readiness probe outlasts the DB service provisioning a new database", async () => {
	// apps/db holds a new database's first query for up to 60s
	// (TURSO_DATABASE_READY_TIMEOUT_MS) plus the Turso API calls before it; a 5s
	// probe failed first deploys.
	const { DATABASE_READY_PROBE_TIMEOUT_MS } = await import("./db-service.js");
	expect(DATABASE_READY_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(
		60_000 + 15_000,
	);
});
