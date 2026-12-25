import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgSchema, text } from "drizzle-orm/pg-core";
import { afterAll, beforeEach, describe, expect, test } from "vitest";

import { db } from "./db.js";
import { DeploymentProtection } from "./schema.js";

const MIGRATIONS = join(import.meta.dirname, "../migrations");
const statementsOf = (name: string) => {
	const folder = readdirSync(MIGRATIONS).find((entry) =>
		entry.endsWith(`_${name}`),
	);
	return readFileSync(
		join(MIGRATIONS, String(folder), "migration.sql"),
		"utf8",
	).split("--> statement-breakpoint");
};
/** The two statements that gave projects their protection setting. */
const introduce = statementsOf("deployment_protection").filter(
	(statement) =>
		statement.includes('CREATE TYPE "deployment_protection"') ||
		statement.includes('ALTER TABLE "project" ADD COLUMN'),
);
const changeDefault = statementsOf("deployment_protection_default");

/** A schema of its own, so that the real project table stays as it is. */
const SCHEMA = "private_previews_migration";
const own = drizzle({
	connection: {
		connectionString:
			process.env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5433/ploy",
		options: `-c search_path=${SCHEMA}`,
	},
});
const run = async (statements: string[]) => {
	for (const statement of statements) {
		await own.execute(sql.raw(statement));
	}
};

/** The project table as the API before this change declares it. */
const ownSchema = pgSchema(SCHEMA);
const oldProject = ownSchema.table("project", {
	id: text().primaryKey(),
	deploymentProtection: ownSchema
		.enum("deployment_protection", DeploymentProtection)(
			"deployment_protection",
		)
		.notNull()
		.default(DeploymentProtection.NONE),
});

const settings = async () =>
	Object.fromEntries(
		(
			await own.execute<{ id: string; protection: string }>(
				sql`select id, deployment_protection as protection from project order by id`,
			)
		).rows.map((row) => [row.id, row.protection]),
	);
/** Changes for every row version Postgres writes. */
const rowVersions = async () =>
	(
		await own.execute(
			sql`select id, ctid::text, xmin::text from project order by id`,
		)
	).rows;

describe("private previews for new projects", () => {
	beforeEach(async () => {
		await db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`));
		await db.execute(sql.raw(`create schema ${SCHEMA}`));
		await own.execute(sql`create table project (id text primary key)`);
		// Postgres never wrote a setting into this row: it answers with the
		// default the column had when it was added.
		await own.execute(sql`insert into project values ('before-setting')`);
		await run(introduce);
		await own.insert(oldProject).values([{ id: "after-setting" }]);
		await own.insert(oldProject).values([
			{ id: "chose-all", deploymentProtection: DeploymentProtection.ALL },
			{ id: "chose-none", deploymentProtection: DeploymentProtection.NONE },
		]);
	});

	afterAll(async () => {
		await db.execute(sql.raw(`drop schema if exists ${SCHEMA} cascade`));
		await own.$client.end();
	});

	test("changes no existing project", async () => {
		const before = {
			"after-setting": "none",
			"before-setting": "none",
			"chose-all": "all",
			"chose-none": "none",
		};
		expect(await settings()).toEqual(before);
		const versions = await rowVersions();

		await run(changeDefault);

		expect(await settings()).toEqual(before);
		expect(await rowVersions()).toEqual(versions);

		// Also not once Postgres rewrites the old rows.
		await own.execute(sql`update project set id = id`);
		await own.execute(sql.raw(`vacuum full ${SCHEMA}.project`));
		expect(await settings()).toEqual(before);
	});

	test("covers projects an older API creates during the release", async () => {
		await run(changeDefault);
		await own.insert(oldProject).values({ id: "from-old-api" });
		expect(await settings()).toMatchObject({ "from-old-api": "previews" });
	});
});
