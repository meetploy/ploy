import {
	type Client,
	type InValue,
	type ResultSet,
	createClient,
} from "@libsql/client";

interface DbMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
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
	return {
		results: rs.rows.map((row) => ({ ...row })) as Record<string, unknown>[],
		success: true,
		meta: {
			duration: durationMs,
			rows_read: rs.rows.length,
			rows_written: Number(rs.rowsAffected),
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

export function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let current = "";
	let inSingleQuote = false;
	let inDoubleQuote = false;
	let inLineComment = false;
	let inBlockComment = false;

	for (let index = 0; index < sql.length; index += 1) {
		const char = sql[index] ?? "";
		const nextChar = sql[index + 1] ?? "";

		if (inLineComment) {
			current += char;
			if (char === "\n") {
				inLineComment = false;
			}
			continue;
		}

		if (inBlockComment) {
			current += char;
			if (char === "*" && nextChar === "/") {
				current += nextChar;
				index += 1;
				inBlockComment = false;
			}
			continue;
		}

		if (!inSingleQuote && !inDoubleQuote) {
			if (char === "-" && nextChar === "-") {
				current += char + nextChar;
				index += 1;
				inLineComment = true;
				continue;
			}

			if (char === "/" && nextChar === "*") {
				current += char + nextChar;
				index += 1;
				inBlockComment = true;
				continue;
			}
		}

		if (char === "'" && !inDoubleQuote) {
			current += char;
			if (nextChar === "'" && inSingleQuote) {
				current += nextChar;
				index += 1;
				continue;
			}
			inSingleQuote = !inSingleQuote;
			continue;
		}

		if (char === '"' && !inSingleQuote) {
			current += char;
			if (nextChar === '"' && inDoubleQuote) {
				current += nextChar;
				index += 1;
				continue;
			}
			inDoubleQuote = !inDoubleQuote;
			continue;
		}

		if (char === ";" && !inSingleQuote && !inDoubleQuote) {
			const statement = current.trim();
			if (statement.length > 0) {
				statements.push(statement);
			}
			current = "";
			continue;
		}

		current += char;
	}

	const trailingStatement = current.trim();
	if (trailingStatement.length > 0) {
		statements.push(trailingStatement);
	}

	return statements;
}
