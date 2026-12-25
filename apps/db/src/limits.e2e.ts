import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import { freePorts } from "./testing/free-ports.js";

/**
 * Exercises the real DB service over HTTP so we know the statement limits are
 * actually enforced on the path workers use, and exactly where they stop
 * applying. Two service instances are started: one with tight limits, one with
 * the shipped defaults.
 */

const [TIGHT_PORT, DEFAULT_PORT] = await freePorts(2);
const TIGHT_URL = `http://localhost:${String(TIGHT_PORT)}`;
const DEFAULT_URL = `http://localhost:${String(DEFAULT_PORT)}`;

const TIGHT_LIMITS = {
	DB_MAX_SQL_LENGTH_BYTES: "200",
	DB_MAX_SQL_BOUND_PARAMS: "5",
	DB_MAX_BATCH_STATEMENTS: "3",
	DB_MAX_EXEC_LENGTH_BYTES: "400",
	DB_MAX_EXEC_STATEMENTS: "6",
};

const DATABASE_ID = "limits-e2e";

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const serveEntry = join(import.meta.dirname, "serve.ts");

interface DbResultMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
	changes: number;
	last_row_id: number;
	changed_db: boolean;
}

interface DbResponse {
	success?: boolean;
	error?: string;
	results?: unknown[];
	meta?: DbResultMeta;
}

const processes: ChildProcess[] = [];
const storageDirs: string[] = [];
const serviceOutput: string[] = [];

async function startService(
	port: number,
	limits: Record<string, string>,
): Promise<void> {
	const storageDir = await mkdtemp(join(tmpdir(), "ploy-db-limits-"));
	storageDirs.push(storageDir);

	const env = { ...process.env };
	delete env.DB_MAX_SQL_LENGTH_BYTES;
	delete env.DB_MAX_SQL_BOUND_PARAMS;
	delete env.DB_MAX_BATCH_STATEMENTS;
	delete env.DB_MAX_EXEC_LENGTH_BYTES;
	delete env.DB_MAX_EXEC_STATEMENTS;

	// Spawn node directly (rather than the tsx shell shim) so killing the child
	// actually stops the server instead of orphaning a grandchild process.
	const child = spawn(process.execPath, ["--import", "tsx", serveEntry], {
		cwd: repoRoot,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			...env,
			...limits,
			PORT: String(port),
			DB_STORAGE_MODE: "basic",
			LOG_PRETTY: "false",
			DB_STORAGE_DIR: storageDir,
		},
	});
	processes.push(child);

	child.stdout?.on("data", (data: Buffer) => {
		serviceOutput.push(data.toString());
		process.stdout.write(`[db:${String(port)}] ${data.toString()}`);
	});
	child.stderr?.on("data", (data: Buffer) => {
		process.stderr.write(`[db:${String(port)}] ${data.toString()}`);
	});

	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(
				`DB service on port ${String(port)} exited with code ${String(child.exitCode)}`,
			);
		}
		try {
			const response = await fetch(`http://localhost:${String(port)}/`);
			if (response.ok) {
				return;
			}
		} catch {
			// Not listening yet
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}

	throw new Error(`DB service on port ${String(port)} failed to start`);
}

async function post(
	url: string,
	body: Record<string, unknown>,
): Promise<{ status: number; body: DbResponse }> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ databaseId: DATABASE_ID, ...body }),
	});

	return {
		status: response.status,
		body: (await response.json()) as DbResponse,
	};
}

async function countRows(url: string): Promise<number> {
	const { body } = await post(url, {
		method: "prepare",
		query: "SELECT COUNT(*) AS count FROM items",
	});
	return (body.results?.[0] as { count: number }).count;
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => "(?)").join(",");
}

function values(count: number): unknown[] {
	return Array.from({ length: count }, (_, index) => index);
}

describe("db service statement limits", () => {
	beforeAll(async () => {
		await Promise.all([
			startService(TIGHT_PORT, TIGHT_LIMITS),
			startService(DEFAULT_PORT, {}),
		]);

		for (const url of [TIGHT_URL, DEFAULT_URL]) {
			const { status } = await post(url, {
				method: "exec",
				query:
					"CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, value TEXT)",
			});
			expect(status).toBe(200);
		}
	}, 60000);

	afterAll(async () => {
		await Promise.all(
			processes.map(
				(child) =>
					new Promise<void>((resolve) => {
						if (child.exitCode !== null || child.signalCode !== null) {
							resolve();
							return;
						}
						child.once("exit", () => resolve());
						child.kill("SIGKILL");
					}),
			),
		);
		await Promise.all(
			storageDirs.map((dir) => rm(dir, { recursive: true, force: true })),
		);
	});

	test("correlates input rejections in the real DB service", async () => {
		const requestId = "7879176e-f5e2-4b56-9fef-47054ed53a2d";
		const response = await fetch(TIGHT_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Request-Id": requestId,
				"X-Trace-Id": "fixture-trace",
			},
			body: JSON.stringify({
				databaseId: DATABASE_ID,
				method: "prepare",
				query: "SELECT 1",
				params: [1, 2, 3, 4, 5, 6],
			}),
		});
		expect(response.status).toBe(400);
		expect(response.headers.get("X-Request-Id")).toBe(requestId);
		await response.arrayBuffer();
		await expect.poll(() => serviceOutput.join("")).toContain(requestId);
		const record = serviceOutput
			.join("")
			.split("\n")
			.find((line) => line.startsWith("{") && line.includes(requestId));
		expect(record).toBeDefined();
		expect(JSON.parse(record!) as unknown).toMatchObject({
			request_id: requestId,
			traceId: "fixture-trace",
			failure_domain: "application_input",
			attribution: "confirmed",
			error_code: "input_rejected",
		});
	});

	test("names nothing of a request that must not be recorded", async () => {
		const before = serviceOutput.length;
		const failing = async (headers: Record<string, string>) => {
			const response = await fetch(TIGHT_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify({
					databaseId: DATABASE_ID,
					method: "prepare",
					query: "SELECT secret_column FROM secret_table",
				}),
			});
			expect(response.status).toBe(500);
			expect(await response.text()).toContain("secret_table");
		};
		const written = () => serviceOutput.slice(before).join("");

		await failing({ [REQUEST_LOGS_HEADER]: "off" });
		await expect.poll(written).toContain("DB request failed");
		expect(written()).not.toContain("secret_");
		expect(written()).not.toContain(DATABASE_ID);

		await failing({});
		await expect.poll(written).toContain("secret_table");
	});

	describe("with tight limits (200 bytes, 5 params, 3 statements)", () => {
		test("accepts a statement inside every limit", async () => {
			const { status, body } = await post(TIGHT_URL, {
				method: "prepare",
				query: "INSERT INTO items (value) VALUES (?),(?),(?),(?),(?)",
				params: ["a", "b", "c", "d", "e"],
			});

			expect(status).toBe(200);
			expect(body.success).toBe(true);
			expect(body.meta?.rows_written).toBe(5);
		});

		test("rejects one bound param over the limit with 400", async () => {
			const before = await countRows(TIGHT_URL);

			const { status, body } = await post(TIGHT_URL, {
				method: "prepare",
				query: "INSERT INTO items (value) VALUES (?),(?),(?),(?),(?),(?)",
				params: ["a", "b", "c", "d", "e", "f"],
			});

			expect(status).toBe(400);
			expect(body.success).toBe(false);
			expect(body.error).toMatch(
				/6 bound params exceeds DB_MAX_SQL_BOUND_PARAMS \(5\)/,
			);
			// Rejected before touching SQLite
			expect(await countRows(TIGHT_URL)).toBe(before);
		});

		test("rejects SQL text over the byte limit with 400", async () => {
			const { status, body } = await post(TIGHT_URL, {
				method: "prepare",
				query: `SELECT '${"a".repeat(250)}' AS value`,
			});

			expect(status).toBe(400);
			expect(body.error).toMatch(
				/bytes exceeds DB_MAX_SQL_LENGTH_BYTES \(200\)/,
			);
		});

		test("counts UTF-8 bytes rather than characters", async () => {
			// 60 emoji: 60 characters, 240 bytes
			const query = `SELECT '${"😀".repeat(60)}' AS value`;

			const { status, body } = await post(TIGHT_URL, {
				method: "prepare",
				query,
			});

			expect(query.length).toBeLessThan(200);
			expect(status).toBe(400);
			expect(body.error).toMatch(/exceeds DB_MAX_SQL_LENGTH_BYTES/);
		});

		test("rejects a batch over the statement limit and applies none of it", async () => {
			const before = await countRows(TIGHT_URL);

			const { status, body } = await post(TIGHT_URL, {
				method: "batch",
				statements: Array.from({ length: 4 }, () => ({
					query: "INSERT INTO items (value) VALUES ('batch')",
				})),
			});

			expect(status).toBe(400);
			expect(body.error).toMatch(
				/Batch of 4 statements exceeds DB_MAX_BATCH_STATEMENTS \(3\)/,
			);
			expect(await countRows(TIGHT_URL)).toBe(before);
		});

		test("rejects a legal-sized batch when one statement breaks a limit", async () => {
			const before = await countRows(TIGHT_URL);

			const { status, body } = await post(TIGHT_URL, {
				method: "batch",
				statements: [
					{ query: "INSERT INTO items (value) VALUES ('ok')" },
					{
						query: "INSERT INTO items (value) VALUES (?),(?),(?),(?),(?),(?)",
						params: ["a", "b", "c", "d", "e", "f"],
					},
				],
			});

			expect(status).toBe(400);
			expect(body.error).toMatch(/exceeds DB_MAX_SQL_BOUND_PARAMS \(5\)/);
			expect(await countRows(TIGHT_URL)).toBe(before);
		});

		test("accepts a batch at exactly the statement limit", async () => {
			const before = await countRows(TIGHT_URL);

			const { status } = await post(TIGHT_URL, {
				method: "batch",
				statements: Array.from({ length: 3 }, () => ({
					query: "INSERT INTO items (value) VALUES ('batch')",
				})),
			});

			expect(status).toBe(200);
			expect(await countRows(TIGHT_URL)).toBe(before + 3);
		});

		test("holds each statement in an exec script to the per-statement limit", async () => {
			const { status, body } = await post(TIGHT_URL, {
				method: "exec",
				query: `CREATE TABLE IF NOT EXISTS big_${"x".repeat(220)} (id INTEGER)`,
			});

			expect(status).toBe(400);
			expect(body.error).toMatch(/exceeds DB_MAX_SQL_LENGTH_BYTES/);
		});

		test("gives exec its own statement cap, above the batch cap", async () => {
			// A batch of 4 is rejected, but exec allows 6 statements because
			// migrations arrive as one script.
			const query = Array.from(
				{ length: 6 },
				(_, index) => `INSERT INTO items VALUES (NULL,'${String(index)}');`,
			).join("");

			const before = await countRows(TIGHT_URL);
			const { status, body } = await post(TIGHT_URL, {
				method: "exec",
				query,
			});

			expect(status).toBe(200);
			expect(body.success).toBe(true);
			expect(await countRows(TIGHT_URL)).toBe(before + 6);
		});

		test("rejects an exec script over the statement cap and applies none of it", async () => {
			const before = await countRows(TIGHT_URL);

			const { status, body } = await post(TIGHT_URL, {
				method: "exec",
				query: Array.from(
					{ length: 7 },
					(_, index) => `INSERT INTO items VALUES (NULL,'${String(index)}');`,
				).join(""),
			});

			expect(status).toBe(400);
			expect(body.error).toMatch(
				/SQL script of 7 statements exceeds DB_MAX_EXEC_STATEMENTS \(6\)/,
			);
			expect(await countRows(TIGHT_URL)).toBe(before);
		});

		test("applies the script caps to multi as well", async () => {
			// The dashboard SQL console sends multi-statement scripts as `multi`.
			const before = await countRows(TIGHT_URL);

			const accepted = await post(TIGHT_URL, {
				method: "multi",
				query: "INSERT INTO items VALUES (NULL,'m1');SELECT 1;",
			});
			expect(accepted.status).toBe(200);
			expect(await countRows(TIGHT_URL)).toBe(before + 1);

			const rejected = await post(TIGHT_URL, {
				method: "multi",
				query: Array.from(
					{ length: 7 },
					(_, index) => `INSERT INTO items VALUES (NULL,'m${String(index)}');`,
				).join(""),
			});
			expect(rejected.status).toBe(400);
			expect(rejected.body.error).toMatch(
				/SQL script of 7 statements exceeds DB_MAX_EXEC_STATEMENTS \(6\)/,
			);
			expect(await countRows(TIGHT_URL)).toBe(before + 1);
		});

		test("rejects an exec script over the script byte cap", async () => {
			const { status, body } = await post(TIGHT_URL, {
				method: "exec",
				query: Array.from(
					{ length: 5 },
					() => `INSERT INTO items VALUES (NULL,'${"a".repeat(80)}');`,
				).join(""),
			});

			expect(status).toBe(400);
			expect(body.error).toMatch(
				/SQL script of \d+ bytes exceeds DB_MAX_EXEC_LENGTH_BYTES \(400\)/,
			);
		});

		test("keeps returning 500 for non-limit errors", async () => {
			const { status, body } = await post(TIGHT_URL, {
				method: "prepare",
				query: "SELECT * FROM missing_table",
			});

			expect(status).toBe(500);
			expect(body.success).toBe(false);
			expect(body.error).toMatch(/no such table/);
		});
	});

	describe("with default limits (Cloudflare D1 parity)", () => {
		test("accepts 100 bound params and rejects 101", async () => {
			const accepted = await post(DEFAULT_URL, {
				method: "prepare",
				query: `INSERT INTO items (value) VALUES ${placeholders(100)}`,
				params: values(100),
			});
			expect(accepted.status).toBe(200);
			expect(accepted.body.meta?.rows_written).toBe(100);

			const rejected = await post(DEFAULT_URL, {
				method: "prepare",
				query: `INSERT INTO items (value) VALUES ${placeholders(101)}`,
				params: values(101),
			});
			expect(rejected.status).toBe(400);
			expect(rejected.body.error).toMatch(
				/101 bound params exceeds DB_MAX_SQL_BOUND_PARAMS \(100\)/,
			);
		});

		test("accepts SQL text at exactly 100 KB and rejects one byte more", async () => {
			// `SELECT length('` + body + `') AS length` is 27 bytes of wrapper
			const wrapper = "SELECT length('') AS length".length;
			const build = (bytes: number) =>
				`SELECT length('${"a".repeat(bytes - wrapper)}') AS length`;

			const accepted = await post(DEFAULT_URL, {
				method: "prepare",
				query: build(102400),
			});
			expect(Buffer.byteLength(build(102400), "utf8")).toBe(102400);
			expect(accepted.status).toBe(200);
			expect(accepted.body.results?.[0]).toEqual({
				length: 102400 - wrapper,
			});

			const rejected = await post(DEFAULT_URL, {
				method: "prepare",
				query: build(102401),
			});
			expect(rejected.status).toBe(400);
			expect(rejected.body.error).toMatch(
				/102401 bytes exceeds DB_MAX_SQL_LENGTH_BYTES \(102400\)/,
			);
		});

		test("accepts a migration-sized exec script larger than one statement may be", async () => {
			// 150 statements totalling ~150 KB: over the 100 KB per-statement cap
			// as a whole, but every statement inside it is small. This is the
			// shape a real migration file arrives in.
			const query = Array.from(
				{ length: 150 },
				() => `INSERT INTO items (value) VALUES ('${"a".repeat(1000)}');`,
			).join("\n");

			const { status, body } = await post(DEFAULT_URL, {
				method: "exec",
				query,
			});

			expect(Buffer.byteLength(query, "utf8")).toBeGreaterThan(100 * 1024);
			expect(status).toBe(200);
			expect(body.success).toBe(true);
		});

		test("accepts a 100-statement batch and rejects 101", async () => {
			const statement = {
				query: "INSERT INTO items (value) VALUES ('bulk')",
			};

			const accepted = await post(DEFAULT_URL, {
				method: "batch",
				statements: Array.from({ length: 100 }, () => statement),
			});
			expect(accepted.status).toBe(200);

			const rejected = await post(DEFAULT_URL, {
				method: "batch",
				statements: Array.from({ length: 101 }, () => statement),
			});
			expect(rejected.status).toBe(400);
			expect(rejected.body.error).toMatch(
				/Batch of 101 statements exceeds DB_MAX_BATCH_STATEMENTS \(100\)/,
			);
		});
	});

	// D1 returns the affected-row count under `changes` as well as
	// `rows_written`, plus `last_row_id` and `changed_db`. Workers written
	// against D1 read whichever of those they were taught to, so the service
	// has to populate all of them or a ported worker silently sees `undefined`
	// and treats a successful write as zero rows.
	describe("result metadata (Cloudflare D1 parity)", () => {
		test("reports a write under both changes and rows_written", async () => {
			const { status, body } = await post(DEFAULT_URL, {
				method: "prepare",
				query: "INSERT INTO items (value) VALUES (?)",
				params: ["meta-single"],
			});

			expect(status).toBe(200);
			expect(body.meta?.rows_written).toBe(1);
			expect(body.meta?.changes).toBe(1);
			expect(body.meta?.changed_db).toBe(true);
			expect(body.meta?.last_row_id).toBeGreaterThan(0);
		});

		test("reports zero changes for a read", async () => {
			const { status, body } = await post(DEFAULT_URL, {
				method: "prepare",
				query: "SELECT value FROM items LIMIT 1",
			});

			expect(status).toBe(200);
			expect(body.meta?.changes).toBe(0);
			expect(body.meta?.rows_written).toBe(0);
			expect(body.meta?.changed_db).toBe(false);
		});

		test("reports changes per statement in a batch", async () => {
			const response = await fetch(DEFAULT_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId: DATABASE_ID,
					method: "batch",
					statements: [
						{
							query: "INSERT INTO items (value) VALUES (?)",
							params: ["meta-batch"],
						},
						{ query: "SELECT value FROM items LIMIT 1" },
					],
				}),
			});
			const results = (await response.json()) as DbResponse[];

			expect(response.status).toBe(200);
			expect(results[0]?.meta?.changes).toBe(1);
			expect(results[0]?.meta?.changed_db).toBe(true);
			expect(results[1]?.meta?.changes).toBe(0);
			expect(results[1]?.meta?.changed_db).toBe(false);
		});

		test("keeps the full meta shape on exec and on errors", async () => {
			const exec = await post(DEFAULT_URL, {
				method: "exec",
				query: "CREATE TABLE IF NOT EXISTS meta_probe (id INTEGER PRIMARY KEY)",
			});
			expect(exec.status).toBe(200);
			expect(exec.body.meta?.changes).toBe(0);
			expect(exec.body.meta?.changed_db).toBe(false);

			const failed = await post(DEFAULT_URL, {
				method: "prepare",
				query: "SELECT * FROM definitely_missing_table",
			});
			expect(failed.status).toBe(500);
			expect(failed.body.meta?.changes).toBe(0);
			expect(failed.body.meta?.changed_db).toBe(false);
		});
	});
});
