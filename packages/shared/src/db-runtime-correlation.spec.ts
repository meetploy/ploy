import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { DB_RUNTIME_CODE_PRODUCTION } from "./db-runtime.js";

interface Binding {
	prepare: (sql: string) => { run: () => Promise<unknown> };
	exec: (sql: string) => Promise<unknown>;
	dump: () => Promise<unknown>;
	batch: (statements: unknown[]) => Promise<unknown>;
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
	id: string,
	traceId?: string,
) => Binding;

describe("a failed DB request", () => {
	const failWith = (headers: Record<string, string>) =>
		initializeDB(
			{
				fetch: async () =>
					Response.json({ error: "reason" }, { status: 500, headers }),
			},
			"http://db/runtime/org/db1",
			"request-1",
		);

	it("is an unavailable service when the DB service reports a timeout", async () => {
		const db = failWith({ "X-Ploy-Error-Code": "timeout" });
		for (const call of [
			db.prepare("SELECT 1").run(),
			db.exec("SELECT 1"),
			db.batch([]),
			db.dump(),
		]) {
			await expect(call).rejects.toMatchObject({
				name: "PloyServiceUnavailableError",
				status: 503,
			});
		}
	});

	it("says whether the statement was sent", async () => {
		await expect(
			failWith({ "X-Ploy-Error-Code": "timeout", "X-Ploy-Db-Not-Sent": "true" })
				.prepare("INSERT INTO t VALUES (1)")
				.run(),
		).rejects.toMatchObject({ status: 503, notSent: true });
		await expect(
			failWith({ "X-Ploy-Error-Code": "timeout" })
				.prepare("INSERT INTO t VALUES (1)")
				.run(),
		).rejects.toMatchObject({ status: 503, notSent: false });
	});

	it("stays a plain error for anything else", async () => {
		await expect(
			failWith({ "X-Ploy-Error-Code": "invalid_input" })
				.prepare("SELEC 1")
				.run(),
		).rejects.toMatchObject({
			name: "Error",
			message: "DB query failed: reason",
		});
	});
});

describe("private DB request correlation", () => {
	it("keeps concurrent facades and all DB operations correlated without changing resource scope", async () => {
		const seen: Array<{
			endpoint: string;
			id: string | null;
			trace: string | null;
		}> = [];
		const service = {
			fetch: async (endpoint: string, init: RequestInit) => {
				await Promise.resolve();
				const headers = new Headers(init.headers);
				seen.push({
					endpoint,
					id: headers.get("X-Request-Id"),
					trace: headers.get("X-Trace-Id"),
				});
				return Response.json({ success: true, results: [] });
			},
		};
		const first = initializeDB(
			service,
			"http://db/runtime/org/db1",
			"request-1",
			"trace-1",
		);
		const second = initializeDB(
			service,
			"http://db/runtime/org/db2",
			"request-2",
			"trace-2",
		);
		await Promise.all([
			first.prepare("SELECT 1").run(),
			second.exec("SELECT 2"),
			first.batch([]),
			second.dump(),
		]);
		expect(seen).toHaveLength(4);
		for (const record of seen) {
			const suffix = record.endpoint.endsWith("db1") ? "1" : "2";
			expect(record.id).toBe(`request-${suffix}`);
			expect(record.trace).toBe(`trace-${suffix}`);
		}
	});
});
