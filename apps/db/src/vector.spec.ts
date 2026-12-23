import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Client, createClient } from "@libsql/client";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { registerVectorFunctions, splitSqlStatements } from "@meetploy/shared";

import { executeMigration, startDbDeadline } from "./libsql.js";
import { executeBasicMigration } from "./migration.js";

type Outcome = { value: unknown } | { error: string };

function normalizeValue(value: unknown): unknown {
	if (value instanceof ArrayBuffer) {
		return Buffer.from(value).toString("hex");
	}
	if (value instanceof Uint8Array) {
		return Buffer.from(value).toString("hex");
	}
	return value;
}

function stripErrorPrefix(message: string): string {
	return message.replace(/^SQLITE_ERROR: /, "");
}

async function libsqlOutcome(
	client: Client,
	sql: string,
	args: unknown[] = [],
): Promise<Outcome> {
	try {
		const result = await client.execute({
			sql,
			args: args as never,
		});
		return { value: normalizeValue(result.rows[0]?.[0]) };
	} catch (error) {
		return { error: stripErrorPrefix((error as Error).message) };
	}
}

function sqliteOutcome(
	db: Database.Database,
	sql: string,
	args: unknown[] = [],
): Outcome {
	try {
		const row = db
			.prepare(sql)
			.raw()
			.get(...args) as unknown[];
		return { value: normalizeValue(row[0]) };
	} catch (error) {
		return { error: (error as Error).message };
	}
}

function randomVector(dims: number): number[] {
	return Array.from({ length: dims }, () => Math.random() * 2 - 1);
}

describe("vector functions match libSQL", () => {
	let client: Client;
	let db: Database.Database;

	beforeAll(() => {
		client = createClient({ url: "file::memory:" });
		db = new Database(":memory:");
		registerVectorFunctions(db);
	});

	afterAll(() => {
		client.close();
		db.close();
	});

	test.each([
		"SELECT vector32('[1,2.5,0.1]')",
		"SELECT vector('[1,2]')",
		"SELECT vector64('[1,2]')",
		"SELECT vector32(vector64('[1,0.5]'))",
		"SELECT vector_extract(vector32('[1,2.5,0.1]'))",
		"SELECT vector_extract(vector32(' [ 1 , 2e3 ,-0.5 ] '))",
		"SELECT vector_extract(vector32('[1.5,100000,1000000,0.0001,0.00001,3.14159265,-2.5e-7]'))",
		"SELECT vector_extract(vector64('[0.1,123456789]'))",
		"SELECT vector_extract(vector32('[]'))",
		"SELECT vector_extract('[1,2]')",
		"SELECT vector_extract(x'0000803f00000040')",
		"SELECT vector_distance_cos(vector32('[1,0]'), vector32('[0,1]'))",
		"SELECT vector_distance_cos(vector32('[1,0]'), vector32('[1,0]'))",
		"SELECT vector_distance_cos(vector32('[1,1]'), vector32('[1,0]'))",
		"SELECT vector_distance_cos(vector32('[1,0]'), vector32('[-1,0]'))",
		"SELECT vector_distance_cos(vector32('[1,2,3]'), '[1,2,4]')",
		"SELECT vector_distance_cos('[0.1,0.2,0.3]', '[0.3,0.2,0.1]')",
		"SELECT vector_distance_cos(vector64('[1,0]'), vector64('[1,1]'))",
		"SELECT vector_distance_cos(vector32('[0,0]'), vector32('[0,1]'))",
		"SELECT vector_distance_l2(vector32('[1,0]'), vector32('[0,1]'))",
		"SELECT vector_distance_l2('[1,2]', '[1,2]')",
		"SELECT vector_distance_l2(vector64('[1,0]'), vector64('[0,1]'))",
		"SELECT typeof(vector_distance_cos(vector32('[1,2]'), '[2,1]'))",
		"SELECT vector_distance_cos(vector32('[1,0]'), vector32('[0,1,2]'))",
		"SELECT vector_distance_cos(vector64('[1,0]'), vector32('[1,1]'))",
		"SELECT vector_distance_cos(NULL, vector32('[1]'))",
		"SELECT vector_distance_cos(1, vector32('[1]'))",
		"SELECT vector32('[1,x]')",
		"SELECT vector32('1,2')",
		"SELECT vector32('[1,2,]')",
		"SELECT vector32('[nan]')",
		"SELECT vector32(NULL)",
		"SELECT vector32(5)",
		"SELECT vector_extract(x'0000803f00')",
	])("%s", async (sql) => {
		expect(sqliteOutcome(db, sql)).toEqual(await libsqlOutcome(client, sql));
	});

	test("binds Float32Array bytes and JSON text the same way", async () => {
		const bytes = new Uint8Array(new Float32Array([0.5, -1, 2]).buffer);
		for (const [sql, args] of [
			["SELECT vector_extract(vector32(?))", [bytes]],
			["SELECT vector_extract(vector32(?))", ["[0.5,-1,2]"]],
			["SELECT vector_distance_cos(?, vector32('[1,1,1]'))", [bytes]],
		] as const) {
			expect(sqliteOutcome(db, sql, [...args])).toEqual(
				await libsqlOutcome(client, sql, [...args]),
			);
		}
	});

	test("caps vectors at libSQL's dimension limit", async () => {
		for (const dims of [65536, 65537]) {
			const args = [JSON.stringify(Array(dims).fill(0.5))];
			const sql = "SELECT length(vector32(?))";
			expect(sqliteOutcome(db, sql, args)).toEqual(
				await libsqlOutcome(client, sql, args),
			);
		}
	});

	test("matches 1536-dimension distances within float32 precision", async () => {
		for (let run = 0; run < 25; run++) {
			const args = [
				JSON.stringify(randomVector(1536)),
				JSON.stringify(randomVector(1536)),
			];
			for (const fn of ["vector_distance_cos", "vector_distance_l2"]) {
				const sql = `SELECT ${fn}(vector32(?), vector32(?))`;
				const expected = await libsqlOutcome(client, sql, args);
				const actual = sqliteOutcome(db, sql, args);
				expect("value" in actual && "value" in expected).toBe(true);
				expect(
					Math.abs(
						(actual as { value: number }).value -
							(expected as { value: number }).value,
					),
				).toBeLessThan(1e-6);
			}
		}
	});

	test("returns the same partition-filtered top-k rows", async () => {
		const schema = `CREATE TABLE chunks (
			id INTEGER PRIMARY KEY,
			agent_id TEXT NOT NULL,
			embedding F32_BLOB(1536) NOT NULL
		);
		CREATE INDEX chunks_agent_id ON chunks (agent_id)`;
		await client.executeMultiple(schema);
		db.exec(schema);

		const insert =
			"INSERT INTO chunks (agent_id, embedding) VALUES (?, vector32(?))";
		for (let index = 0; index < 150; index++) {
			const args = [`agent-${index % 3}`, JSON.stringify(randomVector(1536))];
			await client.execute({ sql: insert, args });
			db.prepare(insert).run(...args);
		}

		const search = `SELECT id, distance FROM (
			SELECT id, vector_distance_cos(embedding, vector32(?)) AS distance
			FROM chunks
			WHERE agent_id = ?
		)
		WHERE distance <= ?
		ORDER BY distance
		LIMIT ?`;
		const args = [JSON.stringify(randomVector(1536)), "agent-1", 1.05, 10];
		const expected = (await client.execute({ sql: search, args })).rows.map(
			(row) => ({ ...row }),
		);
		const actual = db.prepare(search).all(...args) as Array<{
			id: number;
			distance: number;
		}>;

		expect(expected.length).toBeGreaterThan(0);
		expect(actual.map((row) => row.id)).toEqual(expected.map((row) => row.id));
		for (const [index, row] of actual.entries()) {
			expect(row.distance).toBeCloseTo(expected[index].distance as number, 6);
		}
	});
});

const VECTOR_SETUP = `
CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE chunks (
	id INTEGER PRIMARY KEY,
	agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
	content TEXT NOT NULL,
	embedding F32_BLOB(3) NOT NULL
);
CREATE INDEX chunks_agent_id ON chunks (agent_id);
CREATE VIRTUAL TABLE chunks_fts USING fts5(content);
INSERT INTO agents VALUES ('a1', 'one'), ('a2', 'two');
INSERT INTO chunks (agent_id, content, embedding) VALUES
	('a1', 'refund policy', vector32('[1,0,0]')),
	('a1', 'shipping times', vector32('[0,1,0]')),
	('a2', 'pricing', vector32('[0,0,1]'));
INSERT INTO chunks_fts (rowid, content) SELECT id, content FROM chunks;
`;

const VECTOR_MIGRATION = splitSqlStatements(`
CREATE TABLE __new_agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT);
INSERT INTO __new_agents (id, name) SELECT id, name FROM agents;
DROP TABLE agents;
ALTER TABLE __new_agents RENAME TO agents;
CREATE VIRTUAL TABLE agents_fts USING fts5(name);
INSERT INTO agents_fts (rowid, name) SELECT rowid, name FROM agents;
INSERT INTO chunks (agent_id, content, embedding) VALUES ('a2', 'returns', vector32('[0.9,0.1,0]'));
INSERT INTO chunks_fts (rowid, content) SELECT id, content FROM chunks WHERE content = 'returns';
`);

const SEARCH = `SELECT content, vector_distance_cos(embedding, vector32('[1,0,0]')) AS distance
	FROM chunks WHERE agent_id = ? ORDER BY distance LIMIT 1`;

describe("migrations with vector columns and virtual tables", () => {
	test("libSQL keeps children, embeddings, and full-text indexes through a parent rebuild", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ploy-vector-migration-"));
		const url = `file:${join(dir, "test.db")}`;
		const client = createClient({ url });
		try {
			await client.executeMultiple(VECTOR_SETUP);
			await executeMigration(
				{ databaseId: randomUUID(), storageGroupId: "test", url },
				VECTOR_MIGRATION,
				startDbDeadline(30_000),
			);

			expect(
				(
					await client.execute(
						"SELECT id, agent_id, content, vector_extract(embedding) AS embedding FROM chunks ORDER BY id",
					)
				).rows.map((row) => ({ ...row })),
			).toEqual([
				{
					id: 1,
					agent_id: "a1",
					content: "refund policy",
					embedding: "[1,0,0]",
				},
				{
					id: 2,
					agent_id: "a1",
					content: "shipping times",
					embedding: "[0,1,0]",
				},
				{ id: 3, agent_id: "a2", content: "pricing", embedding: "[0,0,1]" },
				{ id: 4, agent_id: "a2", content: "returns", embedding: "[0.9,0.1,0]" },
			]);
			expect(
				(await client.execute({ sql: SEARCH, args: ["a2"] })).rows[0]?.content,
			).toBe("returns");
			expect(
				(
					await client.execute(
						"SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'returns'",
					)
				).rows.map((row) => row.rowid),
			).toEqual([4]);
			expect((await client.execute("PRAGMA foreign_keys")).rows).toEqual([
				{ foreign_keys: 1 },
			]);
		} finally {
			client.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("basic storage keeps children, embeddings, and full-text indexes through a parent rebuild", () => {
		const db = new Database(":memory:");
		registerVectorFunctions(db);
		db.pragma("foreign_keys = ON");
		try {
			db.exec(VECTOR_SETUP);
			executeBasicMigration(db, VECTOR_MIGRATION);

			expect(
				db
					.prepare(
						"SELECT id, agent_id, content, vector_extract(embedding) AS embedding FROM chunks ORDER BY id",
					)
					.all(),
			).toEqual([
				{
					id: 1,
					agent_id: "a1",
					content: "refund policy",
					embedding: "[1,0,0]",
				},
				{
					id: 2,
					agent_id: "a1",
					content: "shipping times",
					embedding: "[0,1,0]",
				},
				{ id: 3, agent_id: "a2", content: "pricing", embedding: "[0,0,1]" },
				{ id: 4, agent_id: "a2", content: "returns", embedding: "[0.9,0.1,0]" },
			]);
			expect(db.prepare(SEARCH).get("a2")).toMatchObject({
				content: "returns",
			});
			expect(
				db
					.prepare(
						"SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'returns'",
					)
					.pluck()
					.all(),
			).toEqual([4]);
			expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
		} finally {
			db.close();
		}
	});
});
