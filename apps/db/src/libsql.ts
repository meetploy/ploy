interface LibsqlColumn {
	name: string;
	decltype: string | null;
}

interface LibsqlValue {
	type: string;
	value?: string;
	base64?: string;
}

interface LibsqlStatementResult {
	cols: LibsqlColumn[];
	rows: LibsqlValue[][];
	affected_row_count: number;
	last_insert_rowid: string | null;
	replication_index: string | null;
	rows_read: number;
	rows_written: number;
	query_duration_ms: number;
}

interface LibsqlErrorResponse {
	message: string;
	code?: string;
}

interface LibsqlExecuteResponse extends LibsqlErrorResponse {
	result?: LibsqlStatementResult;
}

interface LibsqlBatchResponse extends LibsqlErrorResponse {
	result?: {
		step_results: LibsqlStatementResult[];
		step_errors: Array<LibsqlErrorResponse | null>;
		replication_index: string | null;
	};
}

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

export interface LibsqlReplica {
	httpUrl: string;
	adminUrl?: string | null;
}

export interface LibsqlPlacement {
	databaseId: string;
	namespace: string;
	storageGroupId: string;
	primaryReplica: LibsqlReplica;
}

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function encodeParamValue(value: unknown): LibsqlValue {
	if (value === null || value === undefined) {
		return { type: "null" };
	}

	if (typeof value === "string") {
		return { type: "text", value };
	}

	if (typeof value === "boolean") {
		return { type: "integer", value: value ? "1" : "0" };
	}

	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new Error("Invalid SQL parameter: numbers must be finite");
		}

		if (Number.isInteger(value)) {
			return { type: "integer", value: String(value) };
		}

		return { type: "float", value: String(value) };
	}

	if (typeof value === "bigint") {
		return { type: "integer", value: value.toString() };
	}

	if (value instanceof Date) {
		return { type: "text", value: value.toISOString() };
	}

	if (value instanceof Uint8Array) {
		return {
			type: "blob",
			base64: Buffer.from(value).toString("base64"),
		};
	}

	if (value instanceof ArrayBuffer) {
		return {
			type: "blob",
			base64: Buffer.from(value).toString("base64"),
		};
	}

	throw new Error(
		`Unsupported SQL parameter type: ${Object.prototype.toString.call(value)}`,
	);
}

function decodeValue(value: LibsqlValue): unknown {
	if (value.type === "null") {
		return null;
	}

	if (value.type === "text") {
		return value.value ?? "";
	}

	if (value.type === "integer") {
		const rawValue = value.value ?? "0";
		const parsed = Number(rawValue);
		if (Number.isSafeInteger(parsed)) {
			return parsed;
		}
		return rawValue;
	}

	if (value.type === "float") {
		return Number(value.value ?? "0");
	}

	if (value.type === "blob") {
		const encoded = value.base64 ?? value.value ?? "";
		return Uint8Array.from(Buffer.from(encoded, "base64")).buffer;
	}

	return value.value ?? null;
}

function decodeRows(statementResult: LibsqlStatementResult): Record<string, unknown>[] {
	return statementResult.rows.map((row) => {
		const decodedRow: Record<string, unknown> = {};

		for (let index = 0; index < statementResult.cols.length; index += 1) {
			decodedRow[statementResult.cols[index]?.name ?? String(index)] = decodeValue(
				row[index] ?? { type: "null" },
			);
		}

		return decodedRow;
	});
}

export function toDbResult(statementResult: LibsqlStatementResult): DbResult {
	return {
		results: decodeRows(statementResult),
		success: true,
		meta: {
			duration: statementResult.query_duration_ms,
			rows_read: statementResult.rows_read,
			rows_written: statementResult.affected_row_count,
		},
	};
}

async function fetchLibsqlJson<T>(
	url: string,
	namespace: string,
	body: unknown,
): Promise<T> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-namespace": namespace,
		},
		body: JSON.stringify(body),
	});

	const text = await response.text();
	if (!response.ok) {
		throw new Error(
			`libSQL request failed (${response.status}): ${text || response.statusText}`,
		);
	}

	return (text ? JSON.parse(text) : {}) as T;
}

function assertLibsqlSuccess(
	response: LibsqlExecuteResponse | LibsqlBatchResponse,
): void {
	if (response.result) {
		return;
	}

	throw new Error(response.message || "Unknown libSQL error");
}

export async function executeStatement(
	placement: LibsqlPlacement,
	query: string,
	params: unknown[] = [],
): Promise<DbResult> {
	const response = await fetchLibsqlJson<LibsqlExecuteResponse>(
		`${trimTrailingSlash(placement.primaryReplica.httpUrl)}/v1/execute`,
		placement.namespace,
		{
			stmt: {
				sql: query,
				args: params.map(encodeParamValue),
			},
		},
	);
	assertLibsqlSuccess(response);
	const statementResult = response.result;
	if (!statementResult) {
		throw new Error("libSQL execute did not return a result");
	}

	return toDbResult(statementResult);
}

export async function executeBatch(
	placement: LibsqlPlacement,
	statements: Array<{ query: string; params?: unknown[] }>,
): Promise<DbResult[]> {
	const response = await fetchLibsqlJson<LibsqlBatchResponse>(
		`${trimTrailingSlash(placement.primaryReplica.httpUrl)}/v1/batch`,
		placement.namespace,
		{
			batch: {
				steps: statements.map((statement) => ({
					stmt: {
						sql: statement.query,
						args: (statement.params ?? []).map(encodeParamValue),
					},
				})),
			},
		},
	);
	assertLibsqlSuccess(response);
	const batchResult = response.result;
	if (!batchResult) {
		throw new Error("libSQL batch did not return a result");
	}

	const firstError = batchResult.step_errors.find((error) => error !== null);
	if (firstError) {
		throw new Error(firstError.message);
	}

	return batchResult.step_results.map(toDbResult);
}

export async function dumpNamespace(placement: LibsqlPlacement): Promise<Uint8Array> {
	const response = await fetch(
		`${trimTrailingSlash(placement.primaryReplica.httpUrl)}/dump`,
		{
			headers: {
				"x-namespace": placement.namespace,
			},
		},
	);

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

		if (char === "\"" && !inSingleQuote) {
			current += char;
			if (nextChar === "\"" && inDoubleQuote) {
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
