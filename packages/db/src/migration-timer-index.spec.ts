import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";

import { db } from "./db.js";

const MIGRATIONS = join(import.meta.dirname, "../migrations");
const folder = readdirSync(MIGRATIONS).find((name) =>
	name.endsWith("_timer_entry_pending_owner_idx"),
);
const migration = readFileSync(
	join(MIGRATIONS, String(folder), "migration.sql"),
	"utf8",
);
const documented = (start: string) =>
	String(
		migration.split("\n").find((line) => line.startsWith(`--   ${start}`)),
	).slice(2);
const create = documented("CREATE INDEX CONCURRENTLY");
const check = documented("SELECT indisvalid");
const remove = documented("DROP INDEX CONCURRENTLY");

/** A schema of its own, so that the index of the real table stays as it is. */
const SCHEMA = "timer_index_migration";
const own = drizzle({
	connection: {
		connectionString:
			process.env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5433/ploy",
		options: `-c search_path=${SCHEMA}`,
	},
});

const migrate = () =>
	own.transaction(async (tx) => {
		for (const statement of migration.split("--> statement-breakpoint")) {
			await tx.execute(sql.raw(statement));
		}
	});
const isValid = async () =>
	(await own.execute<{ indisvalid: boolean }>(sql.raw(check))).rows[0]
		?.indisvalid;

/** Leaves the index the way an interrupted build does. */
async function interruptBuild(): Promise<void> {
	await own.execute(
		sql`insert into timer_entry (id, timer_id, scheduled_time) values ('1', 't', now()), ('2', 't', now())`,
	);
	await expect(
		own.execute(
			sql`create unique index concurrently timer_entry_pending_owner_idx on timer_entry (timer_id)`,
		),
	).rejects.toThrow();
	expect(await isValid()).toBe(false);
}

describe("timer index migration", () => {
	beforeEach(async () => {
		await db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`));
		await db.execute(sql.raw(`create schema ${SCHEMA}`));
		await db.execute(
			sql.raw(
				`create table ${SCHEMA}.timer_entry (like public.timer_entry including defaults)`,
			),
		);
	});

	afterAll(async () => {
		await db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`));
		await own.$client.end();
	});

	test("creates the index on a new install", async () => {
		await migrate();
		expect(await isValid()).toBe(true);
		await migrate();
	});

	test("keeps an index created with the documented statement", async () => {
		await own.execute(sql.raw(create));
		expect(await isValid()).toBe(true);
		await expect(own.execute(sql.raw(create))).rejects.toThrow();
		expect(await isValid()).toBe(true);
		await migrate();
	});

	test("stops while the index is not valid and passes once it is", async () => {
		await interruptBuild();
		await expect(migrate()).rejects.toMatchObject({
			cause: { message: expect.stringContaining("is not valid") },
		});
		await expect(own.execute(sql.raw(create))).rejects.toThrow();

		await own.execute(sql.raw(remove));
		await own.execute(sql.raw(create));
		expect(await isValid()).toBe(true);
		await migrate();
	});
});
