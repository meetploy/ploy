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
