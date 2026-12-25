import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { freePorts } from "./testing/free-ports.js";

/**
 * Exercises read-only requests against the real DB service over HTTP, on
 * basic (SQLite file) storage: every way of sending a write must come back
 * 403 and leave the data untouched, while reads keep working.
 */

const [PORT] = await freePorts(1);
const URL = `http://localhost:${String(PORT)}`;
const DATABASE_ID = "read-only-e2e";

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const serveEntry = join(import.meta.dirname, "serve.ts");

let child: ChildProcess | undefined;
let storageDir: string | undefined;

interface DbResponse {
	success?: boolean;
	error?: string;
	errorCode?: string;
	results?: unknown[];
}

async function post(
	body: Record<string, unknown>,
): Promise<{ status: number; body: DbResponse | DbResponse[] }> {
	const response = await fetch(URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ databaseId: DATABASE_ID, ...body }),
	});
	return {
		status: response.status,
		body: (await response.json()) as DbResponse | DbResponse[],
	};
}

async function rows(): Promise<unknown[]> {
	const { body } = await post({
		method: "prepare",
		query: "SELECT id, value FROM items ORDER BY id",
	});
	return (body as DbResponse).results ?? [];
}

describe("db service read-only requests", () => {
	beforeAll(async () => {
		storageDir = await mkdtemp(join(tmpdir(), "ploy-db-read-only-"));
		child = spawn(process.execPath, ["--import", "tsx", serveEntry], {
			cwd: repoRoot,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				PORT: String(PORT),
				DB_STORAGE_MODE: "basic",
				LOG_PRETTY: "false",
				DB_STORAGE_DIR: storageDir,
			},
		});
		child.stderr?.on("data", (data: Buffer) => {
			process.stderr.write(`[db:${String(PORT)}] ${data.toString()}`);
		});

		const deadline = Date.now() + 30000;
		for (;;) {
			if (child.exitCode !== null) {
				throw new Error(`DB service exited with ${String(child.exitCode)}`);
			}
			try {
				if ((await fetch(`${URL}/`)).ok) {
					break;
				}
			} catch {
				// Not listening yet
			}
			if (Date.now() > deadline) {
				throw new Error("DB service failed to start");
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}

		const { status } = await post({
			method: "exec",
			query:
				"CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items (value) VALUES ('a'), ('b');",
		});
		expect(status).toBe(200);
	}, 60000);

	afterAll(async () => {
		if (child && child.exitCode === null && child.signalCode === null) {
			const exited = new Promise<void>((resolve) =>
				child?.once("exit", () => resolve()),
			);
			child.kill("SIGKILL");
			await exited;
		}
		if (storageDir) {
			await rm(storageDir, { recursive: true, force: true });
		}
	});

	test("reads", async () => {
		const { status, body } = await post({
			method: "prepare",
			query: "SELECT value FROM items ORDER BY id",
			readOnly: true,
		});
		expect(status).toBe(200);
		expect((body as DbResponse).results).toEqual([
			{ value: "a" },
			{ value: "b" },
		]);
	});

	test.each([
		["prepare", { query: "DELETE FROM items" }],
		["prepare", { query: "WITH x AS (SELECT 1) UPDATE items SET value = 'x'" }],
		["prepare", { query: "DROP TABLE items" }],
		["multi", { query: "SELECT 1; DELETE FROM items" }],
		[
			"batch",
			{
				statements: [
					{ query: "SELECT 1" },
					{ query: "INSERT INTO items (value) VALUES ('c')" },
				],
			},
		],
	])("refuses a %s write: %j", async (method, payload) => {
		const before = await rows();
		const { status, body } = await post({ method, ...payload, readOnly: true });
		expect(status).toBe(403);
		expect((body as DbResponse).errorCode).toBe("read_only");
		expect(await rows()).toEqual(before);
	});

	test.each(["exec", "migrate", "dump"])(
		"refuses the %s method",
		async (method) => {
			const { status } = await post({
				method,
				query: "DELETE FROM items",
				readOnly: true,
			});
			expect(status).toBe(400);
			expect(await rows()).toHaveLength(2);
		},
	);

	test("a PRAGMA cannot turn writes back on", async () => {
		const before = await rows();
		for (const query of [
			"PRAGMA query_only = OFF; DELETE FROM items",
			"PRAGMA writable_schema = ON; DELETE FROM items",
		]) {
			const { status, body } = await post({
				method: "multi",
				query,
				readOnly: true,
			});
			const results = Array.isArray(body) ? body : [body];
			expect(status === 403 || results.some((r) => r.success === false)).toBe(
				true,
			);
		}
		expect(await rows()).toEqual(before);
	});

	test("still writes without the read-only flag", async () => {
		const { status } = await post({
			method: "prepare",
			query: "INSERT INTO items (value) VALUES ('c')",
		});
		expect(status).toBe(200);
		expect(await rows()).toHaveLength(3);
	});
});
