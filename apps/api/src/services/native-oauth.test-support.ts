import { readFileSync, readdirSync } from "node:fs";

import { db, sql } from "@meetploy/db";

export async function prepareNativeOAuthTestDatabase(): Promise<void> {
	if (!isNativeOAuthTestDatabaseUrl(process.env.DATABASE_URL)) {
		throw new Error(
			"Native OAuth tests require a local PostgreSQL ploytest or ploytest_* DATABASE_URL without query or fragment",
		);
	}
	await db.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(614189227)`);
		const directory = new URL(
			"../../../../packages/db/migrations/",
			import.meta.url,
		);
		for (const entry of readdirSync(directory, { withFileTypes: true })
			.filter((item) => item.isDirectory())
			.sort((a, b) => a.name.localeCompare(b.name))) {
			const migration = readFileSync(
				new URL(`${entry.name}/migration.sql`, directory),
				"utf8",
			);
			const createsCode = migration.includes(
				'CREATE TABLE "native_oauth_code"',
			);
			const createsRegistry = migration.includes(
				'CREATE TABLE "native_oauth_client"',
			);
			if (!createsCode && !createsRegistry) {
				continue;
			}
			const existing = await tx.execute<{
				code: string | null;
				registry: string | null;
			}>(
				sql`SELECT to_regclass('public.native_oauth_code') AS code, to_regclass('public.native_oauth_client') AS registry`,
			);
			const state = existing.rows[0];
			if (
				(createsRegistry && !state.registry) ||
				(createsCode && !state.code)
			) {
				if (createsCode && state.code) {
					throw new Error(
						"Local test schema requires an additive registry migration; refusing to reset existing native tables",
					);
				}
				await tx.execute(sql.raw(migration));
			}
		}
		const registry = await tx.execute<{ name: string | null }>(
			sql`SELECT to_regclass('public.native_oauth_client') AS name`,
		);
		if (!registry.rows[0].name) {
			throw new Error(
				"Generate the reviewed native registry migration before running database tests",
			);
		}
	});
}
export function isNativeOAuthTestDatabaseUrl(
	value: string | undefined,
): boolean {
	try {
		const url = new URL(value || "http://invalid");
		return (
			["postgres:", "postgresql:"].includes(url.protocol) &&
			["localhost", "127.0.0.1"].includes(url.hostname) &&
			/^\/ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}
