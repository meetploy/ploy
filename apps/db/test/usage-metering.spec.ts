import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const { DB_SERVICE_URL, upstream, published } = vi.hoisted(() => {
	const port = "41518";
	process.env.PORT = port;
	process.env.HOST = "127.0.0.1";
	process.env.QUERY_PLAN_SAMPLE_RATE = "0";
	return {
		DB_SERVICE_URL: `http://127.0.0.1:${port}`,
		upstream: { url: "", requests: 0, failingStep: -1 },
		published: vi.fn(async (_entry: Record<string, unknown>) => undefined),
	};
});

vi.mock("@meetploy/cache", () => ({ publishDbUsageLogEntry: published }));
vi.mock("@meetploy/db", () => ({
	StorageMode: { BASIC: "basic", TURSO_CLOUD: "turso-cloud" },
	getStorageMode: () => "turso-cloud",
	ensureDatabasePlacement: async () => undefined,
	getDatabasePlacementWithPrimary: async () => ({
		namespace: "test",
		storageGroupId: "test",
		url: upstream.url,
	}),
	deleteTursoDatabaseStorage: vi.fn(),
	getTursoPitrOldestTimestamp: vi.fn(),
	getTursoReadOnlyGroupAuthToken: vi.fn(),
}));

const STEP_RESULT = {
	cols: [],
	rows: [],
	affected_row_count: 0,
	last_insert_rowid: null,
	rows_read: 100,
	rows_written: 5,
	query_duration_ms: 1,
};

const BEGIN_RESULT = { ...STEP_RESULT, rows_read: 0, rows_written: 0 };

let server: Server;

beforeAll(async () => {
	server = createServer((request, response) => {
		upstream.requests++;
		let body = "";
		request.on("data", (chunk) => (body += String(chunk)));
		request.on("end", () => {
			const { requests } = JSON.parse(body) as {
				requests: Array<{ type: string; batch?: { steps: unknown[] } }>;
			};
			const results = requests.map(({ type, batch }) => {
				const ran = (index: number) =>
					upstream.failingStep < 0 || index < upstream.failingStep;
				return {
					type: "ok",
					response: {
						type,
						result: batch
							? {
									step_results: batch.steps.map((_, index) =>
										!ran(index)
											? null
											: index === 0
												? BEGIN_RESULT
												: STEP_RESULT,
									),
									step_errors: batch.steps.map((_, index) =>
										index === upstream.failingStep
											? { message: "step failed", code: "SQLITE_ERROR" }
											: null,
									),
								}
							: STEP_RESULT,
					},
				};
			});
			response.setHeader("Content-Type", "application/json");
			response.end(JSON.stringify({ baton: null, base_url: null, results }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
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

beforeEach(() => {
	published.mockClear();
	upstream.requests = 0;
	upstream.failingStep = -1;
});

function request(body: Record<string, unknown>, path = "/runtime/org_1/db_1") {
	return fetch(DB_SERVICE_URL + path, {
		method: "POST",
		body: JSON.stringify(body),
	});
}

const TWO_STATEMENTS = {
	batch: {
		method: "batch",
		statements: [{ query: "SELECT 1" }, { query: "SELECT 2" }],
	},
	exec: { method: "exec", query: "SELECT 1; SELECT 2;" },
};

it.each(["batch", "exec"] as const)(
	"records the usage of a %s once",
	async (method) => {
		const response = await request(TWO_STATEMENTS[method]);

		expect(response.status).toBe(200);
		expect(published).toHaveBeenCalledOnce();
		expect(published.mock.calls[0]?.[0]).toMatchObject({
			organizationId: "org_1",
			databaseId: "db_1",
			rowsRead: 200,
			rowsWritten: 10,
			metadata: { method, statementCount: 2 },
		});
	},
);

it.each(["batch", "exec"] as const)(
	"records the usage of the statements that ran in a %s with an error",
	async (method) => {
		// BEGIN and the first statement run; the second one fails.
		upstream.failingStep = 2;

		const response = await request(TWO_STATEMENTS[method]);

		expect(response.status).toBe(500);
		expect(published).toHaveBeenCalledOnce();
		expect(published.mock.calls[0]?.[0]).toMatchObject({
			organizationId: "org_1",
			databaseId: "db_1",
			rowsRead: 100,
			rowsWritten: 5,
			metadata: { method, statementCount: 2 },
		});
	},
);

it("runs migrations for platform callers only", async () => {
	const migration = { method: "migrate", query: "CREATE TABLE t (id INTEGER)" };

	expect((await request(migration)).status).toBe(400);
	expect(upstream.requests).toBe(0);

	expect(
		(await request({ ...migration, databaseId: "db_1" }, "/")).status,
	).toBe(200);
	expect(upstream.requests).toBe(1);
});
