import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";

import { executeBatch, executeMigration, startDbDeadline } from "./libsql.js";
import {
	executeBasicMigration,
	guardedMigrationStatements,
} from "./migration.js";

interface Condition {
	type: string;
	step?: number;
	cond?: Condition;
	conds?: Condition[];
}

/** Minimal Hrana v2 server: a fresh SQLite connection per HTTP stream, real SQL,
 * conditional batch execution, rollback on close. No mocked client.batch/migrate. */
async function startHrana(path: string, ignoreDisable = false) {
	const trace: string[][] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(Buffer.from(chunk));
		}
		const body = JSON.parse(Buffer.concat(chunks).toString()) as {
			requests: {
				type: string;
				sql_id?: number;
				sql?: string;
				stmt?: { sql?: string; sql_id?: number };
				batch?: {
					steps: {
						stmt: { sql?: string; sql_id?: number };
						condition?: Condition;
					}[];
				};
			}[];
		};
		const storedSql = new Map<number, string>();
		const sqlFor = (stmt: { sql?: string; sql_id?: number }) =>
			stmt.sql ?? storedSql.get(stmt.sql_id!)!;
		const db = new Database(path);
		db.pragma("foreign_keys=ON");
		const sqls: string[] = [];
		trace.push(sqls);
		const execute = (sql: string) => {
			sqls.push(sql);
			if (ignoreDisable && /^PRAGMA foreign_keys=off$/i.test(sql)) {
				sql = "SELECT 1";
			}
			const stmt = db.prepare(sql);
			const rows = stmt.reader ? (stmt.raw().all() as unknown[][]) : [];
			const info = stmt.reader ? undefined : stmt.run();
			return {
				cols: stmt.reader
					? stmt.columns().map((c) => ({ name: c.name, decltype: c.type }))
					: [],
				rows: rows.map((row) =>
					row.map((v) =>
						v === null
							? { type: "null" }
							: typeof v === "number"
								? { type: "integer", value: String(v) }
								: { type: "text", value: String(v) },
					),
				),
				affected_row_count: info?.changes ?? 0,
				last_insert_rowid: String(info?.lastInsertRowid ?? 0),
			};
		};
		try {
			const results = body.requests.map((request) => {
				if (request.type === "close") {
					return { type: "ok", response: { type: "close" } };
				}
				if (request.type === "store_sql") {
					storedSql.set(request.sql_id!, request.sql!);
					return { type: "ok", response: { type: "store_sql" } };
				}
				if (request.type === "execute") {
					return {
						type: "ok",
						response: {
							type: "execute",
							result: execute(sqlFor(request.stmt!)),
						},
					};
				}
				if (request.type !== "batch") {
					throw new Error(`Unsupported Hrana request ${request.type}`);
				}
				const stepResults: (ReturnType<typeof execute> | null)[] = [];
				const stepErrors: ({ message: string; code: string } | null)[] = [];
				const matches = (c?: Condition): boolean => {
					if (!c) {
						return true;
					}
					if (c.type === "ok") {
						return Boolean(stepResults[c.step!]);
					}
					if (c.type === "error") {
						return Boolean(stepErrors[c.step!]);
					}
					if (c.type === "not") {
						return !matches(c.cond);
					}
					if (c.type === "and") {
						return c.conds!.every(matches);
					}
					if (c.type === "or") {
						return c.conds!.some(matches);
					}
					if (c.type === "is_autocommit") {
						return !db.inTransaction;
					}
					throw new Error(`Unsupported Hrana condition ${c.type}`);
				};
				for (const step of request.batch!.steps) {
					let result: ReturnType<typeof execute> | null = null;
					let error: { message: string; code: string } | null = null;
					if (matches(step.condition)) {
						try {
							result = execute(sqlFor(step.stmt));
						} catch (e) {
							error = { message: String(e), code: "SQLITE_ERROR" };
						}
					}
					stepResults.push(result);
					stepErrors.push(error);
				}
				return {
					type: "ok",
					response: {
						type: "batch",
						result: { step_results: stepResults, step_errors: stepErrors },
					},
				};
			});
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ baton: null, base_url: null, results }));
		} finally {
			if (db.inTransaction) {
				db.exec("ROLLBACK");
			}
			db.close();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Missing HTTP address");
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		trace,
		close: () =>
			new Promise<void>((resolve, reject) =>
				server.close((e) => (e ? reject(e) : resolve())),
			),
	};
}

const children = [
	"user_organization",
	"account",
	"session",
	"referral_code",
	"referral_application",
];
const setup = [
	"PRAGMA foreign_keys=ON",
	"CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT)",
	"INSERT INTO user VALUES ('u1', 'one'), ('u2', 'two')",
	...children.flatMap((table) => [
		`CREATE TABLE ${table} (id TEXT PRIMARY KEY, user_id TEXT REFERENCES user(id) ON DELETE CASCADE, payload TEXT)`,
		`INSERT INTO ${table} VALUES ('${table}-1', 'u1', 'preserve'), ('${table}-2', 'u2', 'exactly')`,
	]),
	"CREATE TABLE ploy_internal_db_migrations (filename TEXT PRIMARY KEY, checksum TEXT)",
];
const rebuild = [
	"PRAGMA foreign_keys=OFF",
	"CREATE TABLE __new_user (id TEXT PRIMARY KEY, name TEXT, added TEXT)",
	"INSERT INTO __new_user (id, name) SELECT id, name FROM user",
	"DROP TABLE user",
	"ALTER TABLE __new_user RENAME TO user",
	"PRAGMA foreign_keys=ON",
	"INSERT INTO ploy_internal_db_migrations VALUES ('rebuild.sql', 'checksum')",
];

function deadline() {
	return startDbDeadline(30_000);
}

async function withLibsql(
	fn: (
		placement: Parameters<typeof executeMigration>[0],
		client: ReturnType<typeof createClient>,
		trace: string[][],
	) => Promise<void>,
	ignoreDisable = false,
) {
	const dir = await mkdtemp(join(tmpdir(), "ploy-migration-"));
	const path = join(dir, "test.db");
	const client = createClient({ url: `file:${path}` });
	const hrana = await startHrana(path, ignoreDisable);
	try {
		await client.executeMultiple(setup.join(";"));
		await fn(
			{ databaseId: randomUUID(), storageGroupId: "test", url: hrana.url },
			client,
			hrana.trace,
		);
	} finally {
		client.close();
		await hrana.close();
		await rm(dir, { recursive: true, force: true });
	}
}

function withBasic(fn: (db: Database.Database) => void) {
	const db = new Database(":memory:");
	try {
		db.exec(setup.join(";"));
		fn(db);
	} finally {
		db.close();
	}
}

describe("atomic parent-table rebuilds", () => {
	test("reproduces the old batch cascade despite foreign_keys=OFF", async () => {
		await withLibsql(async (placement, client) => {
			await executeBatch(
				placement,
				rebuild.map((query) => ({ query })),
				deadline(),
			);
			for (const table of children) {
				expect((await client.execute(`SELECT * FROM ${table}`)).rows).toEqual(
					[],
				);
			}
		});
	});

	test("libSQL migration preserves every populated child row and commits bookkeeping", async () => {
		await withLibsql(async (placement, client) => {
			const before = await Promise.all(
				children.map((table) =>
					client.execute(`SELECT * FROM ${table} ORDER BY id`),
				),
			);
			await executeMigration(placement, rebuild, deadline());
			for (const [i, table] of children.entries()) {
				expect(
					(await client.execute(`SELECT * FROM ${table} ORDER BY id`)).rows,
				).toEqual(before[i].rows);
			}
			expect(
				(await client.execute("SELECT * FROM ploy_internal_db_migrations"))
					.rows,
			).toEqual([{ filename: "rebuild.sql", checksum: "checksum" }]);
			expect((await client.execute("PRAGMA foreign_keys")).rows).toEqual([
				{ foreign_keys: 1 },
			]);
		});
	});

	test("basic migration preserves every populated child row", () => {
		withBasic((db) => {
			const before = children.map((table) =>
				db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
			);
			executeBasicMigration(db, rebuild);
			for (const [i, table] of children.entries()) {
				expect(db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).toEqual(
					before[i],
				);
			}
			expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
			expect(
				db
					.prepare("SELECT count(*) AS n FROM ploy_internal_db_migrations")
					.get(),
			).toEqual({ n: 1 });
		});
	});

	for (const failure of [
		"INSERT INTO missing_table VALUES (1)",
		"DELETE FROM user WHERE id = 'u1'",
	]) {
		test(`libSQL rolls back schema, data, and bookkeeping on ${failure}`, async () => {
			await withLibsql(async (placement, client) => {
				await expect(
					executeMigration(placement, [...rebuild, failure], deadline()),
				).rejects.toThrow();
				expect(
					(await client.execute("SELECT * FROM user ORDER BY id")).rows,
				).toEqual([
					{ id: "u1", name: "one" },
					{ id: "u2", name: "two" },
				]);
				expect(
					(await client.execute("SELECT * FROM ploy_internal_db_migrations"))
						.rows,
				).toEqual([]);
				for (const table of children) {
					expect(
						(await client.execute(`SELECT * FROM ${table}`)).rows,
					).toHaveLength(2);
				}
				expect((await client.execute("PRAGMA foreign_keys")).rows).toEqual([
					{ foreign_keys: 1 },
				]);
				await executeMigration(placement, rebuild, deadline());
			});
		});

		test(`basic rolls back schema, data, and bookkeeping on ${failure}`, () => {
			withBasic((db) => {
				expect(() =>
					executeBasicMigration(db, [...rebuild, failure]),
				).toThrow();
				expect(db.prepare("SELECT * FROM user ORDER BY id").all()).toEqual([
					{ id: "u1", name: "one" },
					{ id: "u2", name: "two" },
				]);
				expect(
					db.prepare("SELECT * FROM ploy_internal_db_migrations").all(),
				).toEqual([]);
				for (const table of children) {
					expect(db.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(2);
				}
				expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
				executeBasicMigration(db, rebuild);
			});
		});
	}

	test("fails before DDL if foreign keys were not disabled", () => {
		withBasic((db) => {
			expect(() =>
				db.transaction(() => {
					for (const sql of guardedMigrationStatements(rebuild)) {
						db.exec(sql);
					}
				})(),
			).toThrow("CHECK constraint failed");
			expect(db.prepare("SELECT * FROM user").all()).toHaveLength(2);
			expect(db.prepare("SELECT * FROM user_organization").all()).toHaveLength(
				2,
			);
		});
	});

	test.each(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT x", "RELEASE x"])(
		"rejects transaction escape %s before execution",
		(sql) => {
			expect(() =>
				guardedMigrationStatements([
					...rebuild,
					`-- drizzle breakpoint\n/* comment */ ${sql}`,
				]),
			).toThrow("Ploy owns the atomic transaction");
		},
	);
});

test("HTTP migration disables foreign keys before BEGIN and restores them after COMMIT on one stream", async () => {
	await withLibsql(async (placement, _client, trace) => {
		await executeMigration(placement, rebuild, deadline());
		expect(trace).toHaveLength(1);
		expect(trace[0].slice(0, 2)).toEqual([
			"PRAGMA foreign_keys=off",
			"BEGIN DEFERRED",
		]);
		expect(trace[0].slice(-2)).toEqual(["COMMIT", "PRAGMA foreign_keys=on"]);
	});
});

test("HTTP fails closed before DROP when the backend ignores foreign_keys=OFF", async () => {
	await withLibsql(async (placement, client, trace) => {
		await expect(
			executeMigration(placement, rebuild, deadline()),
		).rejects.toThrow();
		expect(trace.flat()).not.toContain("DROP TABLE user");
		expect(trace[0].slice(-2)).toEqual(["ROLLBACK", "PRAGMA foreign_keys=on"]);
		for (const table of ["user", ...children]) {
			expect(
				(await client.execute(`SELECT * FROM ${table}`)).rows,
			).toHaveLength(2);
		}
		expect(
			(await client.execute("SELECT * FROM ploy_internal_db_migrations")).rows,
		).toEqual([]);
	}, true);
});
