import { transform } from "esbuild";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";

import {
	DB_RUNTIME_CODE,
	DB_RUNTIME_CODE_PRODUCTION,
} from "@/runtime/db-runtime.js";
import { createDbHandler } from "@/services/db-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

interface RuntimePreparedStatement {
	bind: (...values: unknown[]) => RuntimePreparedStatement;
	run: () => Promise<{
		results: unknown[];
		success: boolean;
		meta: {
			rows_read: number;
			rows_written: number;
			changes?: number;
			last_row_id?: number;
		};
	}>;
	all: () => Promise<{ results: unknown[] }>;
	first: <T = unknown>(columnName?: string) => Promise<T | null>;
	raw: (options?: { columnNames?: boolean }) => Promise<unknown[][]>;
}

interface RuntimeDBBinding {
	prepare: (query: string) => RuntimePreparedStatement;
	batch: (statements: RuntimePreparedStatement[]) => Promise<
		Array<{
			results: unknown[];
			meta: { changes?: number };
		}>
	>;
	exec: (query: string) => Promise<{ count: number; duration: number }>;
	withSession: (constraintOrBookmark?: string) => {
		prepare: (query: string) => RuntimePreparedStatement;
		batch: RuntimeDBBinding["batch"];
		getBookmark: () => string | null;
	};
}

interface RuntimeModule {
	initializeDB: (bindingName: string, serviceUrl: string) => RuntimeDBBinding;
}

async function loadRuntimeModule(): Promise<RuntimeModule> {
	const transformed = await transform(DB_RUNTIME_CODE, {
		loader: "ts",
		format: "esm",
		target: "es2022",
	});

	return (await import(
		`data:text/javascript;charset=utf-8,${encodeURIComponent(transformed.code)}`
	)) as RuntimeModule;
}

async function loadProductionRuntimeModule(): Promise<{
	initializeDB: (
		service: {
			fetch: (input: string, init?: RequestInit) => Promise<Response>;
		},
		endpoint: string,
	) => RuntimeDBBinding;
}> {
	const transformed = await transform(DB_RUNTIME_CODE_PRODUCTION, {
		loader: "ts",
		format: "esm",
		target: "es2022",
	});

	return (await import(
		`data:text/javascript;charset=utf-8,${encodeURIComponent(transformed.code)}`
	)) as {
		initializeDB: (
			service: {
				fetch: (input: string, init?: RequestInit) => Promise<Response>;
			},
			endpoint: string,
		) => RuntimeDBBinding;
	};
}

describe("db runtime D1 compatibility", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(
			`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`,
		);

		app = new Hono();
		app.post(
			"/db",
			createDbHandler(() => db),
		);
	});

	test("supports exec with Cloudflare-style result metadata", async () => {
		const { initializeDB } = await loadRuntimeModule();
		const binding = initializeDB("DB", "https://mock/db");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			const result = await binding.exec(
				"CREATE TABLE audit (id INTEGER PRIMARY KEY); INSERT INTO audit DEFAULT VALUES;",
			);

			expect(result.count).toBe(2);
			expect(result.duration).toBeGreaterThanOrEqual(0);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("supports prepared batches and raw columnNames responses", async () => {
		const { initializeDB } = await loadRuntimeModule();
		const binding = initializeDB("DB", "https://mock/db");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			const insert = binding
				.prepare("INSERT INTO users (name) VALUES (?)")
				.bind("Ada");
			const select = binding.prepare(
				"SELECT id, name FROM users ORDER BY id ASC",
			);

			const batch = await binding.batch([insert, select]);
			expect(batch[0]?.meta.changes).toBe(1);
			expect(batch[1]?.results).toEqual([{ id: 1, name: "Ada" }]);

			const rows = await binding
				.prepare("SELECT id, name FROM users ORDER BY id ASC")
				.raw({ columnNames: true });
			expect(rows).toEqual([
				["id", "name"],
				[1, "Ada"],
			]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("throws for missing columns in first(columnName)", async () => {
		const { initializeDB } = await loadRuntimeModule();
		const binding = initializeDB("DB", "https://mock/db");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			await binding
				.prepare("INSERT INTO users (name) VALUES (?)")
				.bind("Ada")
				.run();

			await expect(
				binding
					.prepare("SELECT id, name FROM users LIMIT 1")
					.first("missing_column"),
			).rejects.toThrow("D1_ERROR: no such column: missing_column");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("supports withSession prepare, batch, first, and bookmarks", async () => {
		const { initializeDB } = await loadRuntimeModule();
		const binding = initializeDB("DB", "https://mock/db");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			const session = binding.withSession("first-primary");
			const insert = session
				.prepare("INSERT INTO users (name) VALUES (?)")
				.bind("Grace");

			const batch = await session.batch([insert]);
			expect(batch[0]?.meta.changes).toBe(1);

			const user = await session
				.prepare("SELECT id, name FROM users WHERE name = ?")
				.bind("Grace")
				.first<{ id: number; name: string }>();
			expect(user).toEqual({ id: 1, name: "Grace" });
			expect(session.getBookmark()).toBeNull();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("surfaces the DB service's rejection reason from batch", async () => {
		const { initializeDB } = await loadRuntimeModule();
		const binding = initializeDB("DB", "https://mock/db");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			const names = Array.from({ length: 101 }, (_, index) => `user-${index}`);
			const oversized = binding
				.prepare(
					`INSERT INTO users (name) VALUES ${names.map(() => "(?)").join(", ")}`,
				)
				.bind(...names);

			await expect(binding.batch([oversized])).rejects.toThrow(
				"DB batch failed: Statement with 101 bound params exceeds DB_MAX_SQL_BOUND_PARAMS (100)",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("keeps production runtime failure modes aligned with emulator runtime", async () => {
		const { initializeDB } = await loadProductionRuntimeModule();
		const urls: string[] = [];
		const signals: AbortSignal[] = [];
		const binding = initializeDB(
			{
				fetch: async (input, init) => {
					urls.push(input);
					if (init?.signal) {
						signals.push(init.signal);
					}
					const body = JSON.parse(String(init?.body)) as Record<
						string,
						unknown
					>;
					return await app.request("/db", {
						...init,
						body: JSON.stringify({ ...body, databaseId: "db_123" }),
					});
				},
			},
			"https://mock/runtime/org_123/db_123",
		);

		await binding
			.prepare("INSERT INTO users (name) VALUES (?)")
			.bind("Ada")
			.run();

		await expect(
			binding.batch([{ bind: () => ({}) } as RuntimePreparedStatement]),
		).rejects.toThrow("DB batch failed: statement is missing bound query data");

		await expect(
			binding
				.prepare("SELECT id, name FROM users LIMIT 1")
				.first("missing_column"),
		).rejects.toThrow("D1_ERROR: no such column: missing_column");

		const names = Array.from({ length: 101 }, (_, index) => `user-${index}`);
		await expect(
			binding.batch([
				binding
					.prepare(
						`INSERT INTO users (name) VALUES ${names.map(() => "(?)").join(", ")}`,
					)
					.bind(...names),
			]),
		).rejects.toThrow(
			"DB batch failed: Statement with 101 bound params exceeds DB_MAX_SQL_BOUND_PARAMS (100)",
		);
		expect(urls).toEqual([
			"https://mock/runtime/org_123/db_123",
			"https://mock/runtime/org_123/db_123",
			"https://mock/runtime/org_123/db_123",
		]);
		expect(signals).toHaveLength(3);
		expect(signals.every((signal) => !signal.aborted)).toBe(true);
	});

	test.each([
		["emulator", "Float32Array"],
		["emulator", "number[]"],
		["production", "Float32Array"],
		["production", "number[]"],
	] as const)(
		"runs partition-filtered vector search through the %s runtime with a %s binding",
		async (runtime, encoding) => {
			const binding =
				runtime === "emulator"
					? (await loadRuntimeModule()).initializeDB("DB", "https://mock/db")
					: (await loadProductionRuntimeModule()).initializeDB(
							{
								fetch: async (_input, init) =>
									await app.request("/db", {
										...init,
										body: JSON.stringify({
											...(JSON.parse(String(init?.body)) as object),
											databaseId: "db_123",
										}),
									}),
							},
							"https://mock/runtime/org_123/db_123",
						);
			const vector = (values: number[]) =>
				encoding === "Float32Array" ? new Float32Array(values) : values;

			const originalFetch = globalThis.fetch;
			globalThis.fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				return await app.request(new URL(url).pathname, init);
			};

			try {
				await binding.exec(
					"CREATE TABLE chunks (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, content TEXT NOT NULL, embedding F32_BLOB(3) NOT NULL); CREATE INDEX chunks_agent_id ON chunks (agent_id);",
				);
				const rows: Array<[string, string, number[]]> = [
					["a", "close", [1, 0, 0]],
					["a", "near", [0.9, 0.1, 0]],
					["a", "far", [0, 0, 1]],
					["b", "other agent", [1, 0, 0]],
				];
				await binding.batch(
					rows.map(([agentId, content, embedding]) =>
						binding
							.prepare(
								"INSERT INTO chunks (agent_id, content, embedding) VALUES (?, ?, vector32(?))",
							)
							.bind(agentId, content, vector(embedding)),
					),
				);

				const { results } = await binding
					.prepare(
						`SELECT content, distance FROM (
							SELECT content, vector_distance_cos(embedding, vector32(?)) AS distance
							FROM chunks
							WHERE agent_id = ?
						)
						WHERE distance <= ?
						ORDER BY distance
						LIMIT ?`,
					)
					.bind(vector([1, 0, 0]), "a", 0.5, 10)
					.all();

				expect(results).toEqual([
					{ content: "close", distance: 0 },
					{ content: "near", distance: expect.closeTo(0.006116, 4) },
				]);

				const stored = await binding
					.prepare(
						"SELECT vector_extract(embedding) AS vector, embedding FROM chunks WHERE content = ?",
					)
					.bind("near")
					.first<{ vector: string; embedding: number[] }>();
				expect(stored?.vector).toBe("[0.9,0.1,0]");
				expect(
					Array.from(
						new Float32Array(new Uint8Array(stored?.embedding ?? []).buffer),
					),
				).toEqual(Array.from(new Float32Array([0.9, 0.1, 0])));
			} finally {
				globalThis.fetch = originalFetch;
			}
		},
	);

	test("rejects the approximate vector index everywhere", async () => {
		const { initializeDB } = await loadRuntimeModule();
		const binding = initializeDB("DB", "https://mock/db");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			await expect(
				binding
					.prepare("CREATE INDEX users_idx ON users (libsql_vector_idx(name))")
					.run(),
			).rejects.toThrow("libsql_vector_idx() is not supported");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("normalizes production service binding failures", async () => {
		const { initializeDB } = await loadProductionRuntimeModule();
		const binding = initializeDB(
			{
				fetch: async (_input, init) => {
					expect(init?.signal).toBeDefined();
					throw new Error("binding stalled");
				},
			},
			"https://mock/runtime/org_123/db_123",
		);

		await expect(binding.prepare("SELECT 1").run()).rejects.toMatchObject({
			name: "PloyServiceUnavailableError",
			status: 503,
			serviceName: "database",
			message: "database service is temporarily unavailable: binding stalled",
		});
	});
});
