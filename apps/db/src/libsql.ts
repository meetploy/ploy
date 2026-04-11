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
	authToken?: string | null;
}

export interface LibsqlPlacement {
	databaseId: string;
	namespace?: string;
	storageGroupId: string;
	primaryReplica: LibsqlReplica;
	replicas: LibsqlReplica[];
}

type LibsqlRequestPreference = "read" | "write";

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

class LibsqlRequestError extends Error {
	readonly endpoint: string;
	readonly status?: number;

	constructor(message: string, options: { endpoint: string; status?: number }) {
		super(message);
		this.name = "LibsqlRequestError";
		this.endpoint = options.endpoint;
		this.status = options.status;
	}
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
	replica: LibsqlReplica,
	path: string,
	namespace: string | undefined,
	body: unknown,
): Promise<T> {
	const url = `${trimTrailingSlash(replica.httpUrl)}${path}`;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	if (namespace) {
		headers["x-namespace"] = namespace;
	}

	if (replica.authToken) {
		headers.Authorization = `Bearer ${replica.authToken}`;
	}

	let response: Response;

	try {
		response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});
	} catch (error) {
		throw new LibsqlRequestError(
			`libSQL request failed for ${url}: ${
				error instanceof Error ? error.message : String(error)
			}`,
			{ endpoint: replica.httpUrl },
		);
	}

	const text = await response.text();
	if (!response.ok) {
		throw new LibsqlRequestError(
			`libSQL request failed (${response.status}): ${text || response.statusText}`,
			{ endpoint: replica.httpUrl, status: response.status },
		);
	}

	return (text ? JSON.parse(text) : {}) as T;
}

function getPlacementKey(placement: LibsqlPlacement): string {
	return `${placement.storageGroupId}:${placement.namespace}`;
}

const readReplicaCursor = new Map<string, number>();

function dedupeReplicas(replicas: LibsqlReplica[]): LibsqlReplica[] {
	const seen = new Set<string>();
	const deduped: LibsqlReplica[] = [];

	for (const replica of replicas) {
		const key = replica.httpUrl;
		if (seen.has(key)) {
			continue;
		}

		seen.add(key);
		deduped.push(replica);
	}

	return deduped;
}

function rotateReplicas(placement: LibsqlPlacement): LibsqlReplica[] {
	const replicas = dedupeReplicas(placement.replicas);
	if (replicas.length <= 1) {
		return replicas;
	}

	const key = getPlacementKey(placement);
	const cursor = readReplicaCursor.get(key) ?? 0;
	readReplicaCursor.set(key, (cursor + 1) % replicas.length);
	return [...replicas.slice(cursor), ...replicas.slice(0, cursor)];
}

function getCandidates(
	placement: LibsqlPlacement,
	preference: LibsqlRequestPreference,
): LibsqlReplica[] {
	const candidates =
		preference === "read"
			? [...rotateReplicas(placement), placement.primaryReplica]
			: [placement.primaryReplica];

	return dedupeReplicas(candidates);
}

async function executeWithFailover<T>(
	placement: LibsqlPlacement,
	preference: LibsqlRequestPreference,
	operationName: string,
	executor: (replica: LibsqlReplica) => Promise<T>,
): Promise<T> {
	const candidates = getCandidates(placement, preference);
	let lastError: LibsqlRequestError | null = null;

	for (const candidate of candidates) {
		try {
			return await executor(candidate);
		} catch (error) {
			if (!(error instanceof LibsqlRequestError)) {
				throw error;
			}

			lastError = error;
		}
	}

	if (lastError) {
		const attemptedCandidates = candidates.map((candidate) => candidate.httpUrl);
		throw new Error(
			`libSQL ${operationName} failed across ${attemptedCandidates.join(", ")}: ${lastError.message}`,
		);
	}

	throw new Error(`libSQL ${operationName} failed without any configured replicas`);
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
	options: {
		preference?: LibsqlRequestPreference;
	} = {},
): Promise<DbResult> {
	const response = await executeWithFailover(
		placement,
		options.preference ?? "write",
		"execute",
		async (replica) =>
			await fetchLibsqlJson<LibsqlExecuteResponse>(
				replica,
				"/v1/execute",
				placement.namespace,
				{
					stmt: {
						sql: query,
						args: params.map(encodeParamValue),
					},
				},
			),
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
	const response = await executeWithFailover(
		placement,
		"write",
		"batch",
		async (replica) =>
			await fetchLibsqlJson<LibsqlBatchResponse>(
				replica,
				"/v1/batch",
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
			),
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
	return await executeWithFailover(
		placement,
		"write",
		"dump",
		async (replica) => {
			const response = await fetch(`${trimTrailingSlash(replica.httpUrl)}/dump`, {
				headers: {
					...(placement.namespace
						? { "x-namespace": placement.namespace }
						: {}),
					...(replica.authToken
						? { Authorization: `Bearer ${replica.authToken}` }
						: {}),
				},
			});

			if (!response.ok) {
				throw new LibsqlRequestError(
					`libSQL dump failed (${response.status}): ${await response.text()}`,
					{ endpoint: replica.httpUrl, status: response.status },
				);
			}

			return new Uint8Array(await response.arrayBuffer());
		},
	);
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
