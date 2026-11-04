import {
	type Client,
	type InValue,
	type ResultSet,
	createClient,
} from "@libsql/client";

import { guardedMigrationStatements } from "./migration.js";

interface DbMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
	// D1 reports the affected-row count under `changes` as well as
	// `rows_written`, so clients written against D1 read either one. Keep both
	// populated here so a worker behaves the same on Ploy and on D1.
	changes: number;
	last_row_id: number;
	changed_db: boolean;
	query_plan?: string;
}

export interface DbResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: DbMeta;
}

export interface LibsqlPlacement {
	databaseId: string;
	namespace?: string;
	storageGroupId: string;
	url: string;
	authToken?: string;
}

const clientCache = new Map<string, Client>();

function getClient(placement: LibsqlPlacement): Client {
	const key = `${placement.url}|${placement.authToken ?? ""}`;
	let client = clientCache.get(key);
	if (!client) {
		client = createClient({
			url: placement.url,
			authToken: placement.authToken,
		});
		clientCache.set(key, client);
	}
	return client;
}

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function toDbResult(rs: ResultSet, durationMs: number): DbResult {
	const rowsAffected = Number(rs.rowsAffected);

	return {
		results: rs.rows.map((row) => ({ ...row })) as Record<string, unknown>[],
		success: true,
		meta: {
			duration: durationMs,
			rows_read: rs.rows.length,
			rows_written: rowsAffected,
			changes: rowsAffected,
			// libSQL leaves `lastInsertRowid` undefined for anything that is not
			// an INSERT into a rowid table; D1 reports 0 there.
			last_row_id: Number(rs.lastInsertRowid ?? 0),
			changed_db: rowsAffected > 0,
		},
	};
}

export async function executeStatement(
	placement: LibsqlPlacement,
	query: string,
	params: unknown[] = [],
): Promise<DbResult> {
	const client = getClient(placement);
	const start = performance.now();
	const rs = await client.execute({
		sql: query,
		args: params as InValue[],
	});
	return toDbResult(rs, performance.now() - start);
}

export async function executeBatch(
	placement: LibsqlPlacement,
	statements: Array<{ query: string; params?: unknown[] }>,
): Promise<DbResult[]> {
	const client = getClient(placement);
	const start = performance.now();
	const results = await client.batch(
		statements.map((statement) => ({
			sql: statement.query,
			args: (statement.params ?? []) as InValue[],
		})),
	);
	const duration = performance.now() - start;
	return results.map((rs) => toDbResult(rs, duration));
}

export async function dumpNamespace(
	placement: LibsqlPlacement,
): Promise<Uint8Array> {
	const httpUrl = trimTrailingSlash(placement.url).replace(
		/^libsql:/,
		"https:",
	);
	const headers: Record<string, string> = {};
	if (placement.authToken) {
		headers.Authorization = `Bearer ${placement.authToken}`;
	}

	const response = await fetch(`${httpUrl}/dump`, { headers });
	if (!response.ok) {
		throw new Error(
			`libSQL dump failed (${response.status}): ${await response.text()}`,
		);
	}

	return new Uint8Array(await response.arrayBuffer());
}

/** libSQL migrate sends OFF, BEGIN, SQL, COMMIT/ROLLBACK, ON on one stream. */
export async function executeMigration(
	placement: LibsqlPlacement,
	statements: string[],
): Promise<void> {
	const guarded = guardedMigrationStatements(statements);
	await getClient(placement).migrate(guarded);
}
