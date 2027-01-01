import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import { db, pool } from "./db.js";

const MIGRATIONS = join(import.meta.dirname, "../migrations");
const folder = readdirSync(MIGRATIONS).find((name) =>
	name.endsWith("_environment_variable_version"),
);
const migration = readFileSync(
	join(MIGRATIONS, String(folder), "migration.sql"),
	"utf8",
);
const [preflight, replaced] = migration
	.split("\n")
	.filter((line) => line.startsWith("--   SELECT"))
	.map((line) => line.slice(2));

/** A schema of its own, with the table as it is before the migration. */
const SCHEMA = "environment_variable_migration";
const own = drizzle({
	connection: {
		connectionString: pool.options.connectionString,
		options: `-c search_path=${SCHEMA}`,
	},
});

const migrate = () =>
	own.transaction(async (tx) => {
		for (const statement of migration.split("--> statement-breakpoint")) {
			await tx.execute(sql.raw(statement));
		}
	});
const rows = async () =>
	(
		await own.execute<Record<string, unknown>>(
			sql`select * from environment_variable order by id`,
		)
	).rows;
const insert = (id: string, project: string, key: string) =>
	own.execute(
		sql`insert into environment_variable (id, project_id, key, value) values (${id}, ${project}, ${key}, ${id})`,
	);
const version = async (id: string) =>
	(await rows()).find((row) => row.id === id)?.version;

describe("environment variable version migration", () => {
	beforeEach(async () => {
		await db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`));
		await db.execute(sql.raw(`create schema ${SCHEMA}`));
		await own.execute(
			sql`create table environment_variable (id text primary key, project_id text not null, key text not null, value text not null, updated_at timestamp not null default '2026-01-01')`,
		);
	});

	afterAll(async () => {
		await db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`));
		await own.$client.end();
	});

	test("stops at duplicates, names them and changes nothing", async () => {
		await insert("1", "a", "TWICE");
		await insert("2", "a", "TWICE");
		await insert("3", "b", "TWICE");
		const before = await rows();

		expect((await own.execute(sql.raw(preflight))).rows).toEqual([
			{ project_id: "a", key: "TWICE", ids: ["1", "2"] },
		]);
		await expect(migrate()).rejects.toMatchObject({
			cause: { message: expect.stringContaining("Nothing was changed") },
		});
		expect(await rows()).toEqual(before);
	});

	test("sees a duplicate that a writer has not committed yet", async () => {
		await insert("1", "a", "TWICE");
		let result: Promise<unknown> | undefined;
		await own.transaction(async (tx) => {
			await tx.execute(
				sql`insert into environment_variable (id, project_id, key, value) values ('2', 'a', 'TWICE', '2')`,
			);
			result = migrate().then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.waitFor(async () => {
				const waiting = await db.execute(
					sql`select from pg_locks where relation = ${`${SCHEMA}.environment_variable`}::regclass and not granted`,
				);
				expect(waiting.rows).toHaveLength(1);
			});
		});
		expect(await result).toMatchObject({
			cause: { message: expect.stringContaining("Nothing was changed") },
		});
		expect(await rows()).toHaveLength(2);
	});

	test("accepts names too long for an index entry, before and after", async () => {
		// Random, so that Postgres cannot compress it below the limit.
		const long = randomBytes(10_000).toString("hex");
		await insert("1", "a", long);
		expect((await own.execute(sql.raw(preflight))).rows).toEqual([]);
		await migrate();
		await insert("2", "a", `${long}0`);
		await expect(insert("3", "a", long)).rejects.toMatchObject({
			cause: { code: "23505" },
		});
		expect((await rows()).map((row) => row.key)).toEqual([long, `${long}0`]);
	});

	test("finds stored variables that Ploy will replace", async () => {
		await insert("1", "a", "PLOY_CONFIG_VERSIONS");
		await insert("2", "a", "KEY");
		expect((await own.execute(sql.raw(replaced))).rows).toEqual([
			{ project_id: "a", id: "1" },
		]);
	});

	test("keeps existing values without a version until they are written", async () => {
		await insert("1", "a", "KEY");
		expect((await own.execute(sql.raw(preflight))).rows).toEqual([]);
		await migrate();
		expect(await version("1")).toBeNull();
	});

	test("gives every write a new version, whoever writes", async () => {
		await migrate();
		await insert("1", "a", "KEY");
		const seen = new Set([await version("1")]);
		for (const change of [
			// An older API, in the same millisecond: updated_at stays equal.
			sql`value = 'new', updated_at = updated_at`,
			sql`value = '1'`,
			sql`key = 'RENAMED'`,
			sql`key = 'KEY'`,
			sql`value = 'kept', version = version`,
			sql`value = 'chosen', version = 'chosen'`,
		]) {
			await own.execute(sql`update environment_variable set ${change}`);
			seen.add(await version("1"));
		}
		expect(seen.size).toBe(7);
		expect(seen).not.toContain(null);
		expect(seen).not.toContain("chosen");
	});

	test("refuses a second row of the same name, also by rename", async () => {
		await migrate();
		await insert("1", "a", "KEY");
		await insert("2", "a", "OTHER");
		await insert("3", "b", "KEY");
		const issued = await version("1");
		const duplicate = { cause: { code: "23505" } };
		await expect(insert("4", "a", "KEY")).rejects.toMatchObject(duplicate);
		await expect(
			own.execute(
				sql`update environment_variable set key = 'KEY' where id = '2'`,
			),
		).rejects.toMatchObject(duplicate);
		expect(await version("1")).toBe(issued);
	});
});
