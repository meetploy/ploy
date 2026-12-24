/**
 * Database Runtime Code
 *
 * This module provides the runtime code strings that get injected into workers
 * to enable database bindings. The code communicates with a DB service via HTTP.
 *
 * There are two variants:
 * - Emulator: Uses bindingName to identify the database (for local dev)
 * - Production: Uses a private binding with scope fixed in the request URL
 */

/**
 * Runtime code for the emulator environment.
 * Uses bindingName to identify the database.
 *
 * Function signature: initializeDB(bindingName: string, serviceUrl: string)
 */
import { DB_NOT_SENT_HEADER, DB_SERVICE_TIMEOUT_MS } from "./db-budget.js";
import { DB_ERROR_RUNTIME_CODE } from "./db-error.js";
import { DB_PARAMS_RUNTIME_CODE } from "./db-params.js";
import { SERVICE_UNAVAILABLE_RUNTIME_CODE } from "./service-unavailable-runtime.js";

export const DB_RUNTIME_CODE = `${DB_ERROR_RUNTIME_CODE}
${DB_PARAMS_RUNTIME_CODE}

function getFirstValueOrThrow(
  row: Record<string, unknown>,
  colName: string,
): unknown {
  if (!(colName in row)) {
    throw new Error(\`D1_ERROR: no such column: \${colName}\`);
  }

  return row[colName] ?? null;
}

interface DBResult {
  results: unknown[];
  success: boolean;
  meta: {
    duration: number;
    rows_read: number;
    rows_written: number;
    changes: number;
    last_row_id: number;
    changed_db: boolean;
  };
}

interface D1ExecResult {
  count: number;
  duration: number;
}

interface D1DatabaseSession {
  prepare: (query: string) => DBPreparedStatement;
  batch: (statements: DBPreparedStatement[]) => Promise<DBResult[]>;
  getBookmark: () => string | null;
}

interface DBPreparedStatement {
  bind: (...values: unknown[]) => DBPreparedStatement;
  run: () => Promise<DBResult>;
  all: () => Promise<DBResult>;
  first: (colName?: string) => Promise<unknown | null>;
  raw: (options?: { columnNames?: boolean }) => Promise<unknown[][]>;
}

interface Database {
  prepare: (query: string) => DBPreparedStatement;
  dump: () => Promise<ArrayBuffer>;
  batch: (statements: DBPreparedStatement[]) => Promise<DBResult[]>;
  exec: (query: string) => Promise<D1ExecResult>;
  withSession: (constraintOrBookmark?: string) => D1DatabaseSession;
}

export function initializeDB(bindingName: string, serviceUrl: string): Database {
  const db: Database = {
    prepare(query: string): DBPreparedStatement {
      let boundParams: unknown[] = [];

      const stmt: DBPreparedStatement = {
        __db_data: { query, params: boundParams },
        bind(...values: unknown[]) {
          boundParams = values.map((value) => encodeDbParam(value));
          stmt.__db_data = { query, params: boundParams };
          return this;
        },

        async run(): Promise<DBResult> {
          const response = await fetch(serviceUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              bindingName,
              method: "prepare",
              query,
              params: boundParams,
            }),
          });

          if (!response.ok) {
            throw new Error("DB query failed: " + (await readDbErrorMessage(response)));
          }

          return await response.json();
        },

        async all(): Promise<DBResult> {
          return await this.run();
        },

        async first(colName?: string): Promise<unknown | null> {
          const result = await this.run();
          if (result.results.length === 0) {
            return null;
          }

          const firstRow = result.results[0] as Record<string, unknown>;
          if (colName) {
            return getFirstValueOrThrow(firstRow, colName);
          }
          return firstRow;
        },

        async raw(options?: { columnNames?: boolean }): Promise<unknown[][]> {
          const result = await this.run();
          const rows = result.results as Record<string, unknown>[];

          if (rows.length === 0) {
            return [];
          }

          const keys = Object.keys(rows[0]);
          const arrayRows = rows.map((row) => keys.map((key) => row[key]));

          if (options?.columnNames) {
            return [keys, ...arrayRows];
          }

          return arrayRows;
        },
      };

      return stmt;
    },

    async dump(): Promise<ArrayBuffer> {
      const response = await fetch(serviceUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bindingName,
          method: "dump",
        }),
      });

      if (!response.ok) {
        throw new Error("DB dump failed: " + (await readDbErrorMessage(response)));
      }

      return await response.arrayBuffer();
    },

    async batch(statements: DBPreparedStatement[]): Promise<DBResult[]> {
      const stmts = statements.map((stmt) => {
        const stmtData = stmt.__db_data;
        if (!stmtData) {
          throw new Error("DB batch failed: statement is missing bound query data");
        }
        return stmtData;
      });

      const response = await fetch(serviceUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bindingName,
          method: "batch",
          statements: stmts,
        }),
      });

      if (!response.ok) {
        throw new Error("DB batch failed: " + (await readDbErrorMessage(response)));
      }

      return await response.json();
    },

    async exec(query: string): Promise<D1ExecResult> {
      const response = await fetch(serviceUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bindingName,
          method: "exec",
          query,
        }),
      });

      if (!response.ok) {
        throw new Error("DB exec failed: " + (await readDbErrorMessage(response)));
      }

      return await response.json();
    },
    withSession(): D1DatabaseSession {
      return {
        prepare(query: string): DBPreparedStatement {
          return db.prepare(query);
        },
        async batch(statements: DBPreparedStatement[]): Promise<DBResult[]> {
          return await db.batch(statements);
        },
        getBookmark(): string | null {
          return null;
        },
      };
    },
  };

  return db;
}
`;

/**
 * Runtime code for production environment.
 * Uses a private service binding and a fixed, platform-generated scope URL.
 *
 * Function signature: initializeDB(service: Fetcher, endpoint: string)
 */
export const DB_RUNTIME_CODE_PRODUCTION = `${SERVICE_UNAVAILABLE_RUNTIME_CODE}
${DB_ERROR_RUNTIME_CODE}
${DB_PARAMS_RUNTIME_CODE}

// A second longer than the handler waits, so the trusted side of the binding is
// the one that observes a timeout.
var DB_FETCH_TIMEOUT_MS = ${String(DB_SERVICE_TIMEOUT_MS + 1000)};

// The DB service answers a stalled database itself, just before the handler
// would give up, and refuses a statement when too many are open. That is the same
// outage to the worker: a 503, not a bad query. \`notSent\` tells it whether the
// statement can be sent again without applying it twice.
async function createDbResponseError(action, response) {
	const error = new Error(\`DB \${action} failed: \${await readDbErrorMessage(response)}\`);
	if (response.headers?.get("X-Ploy-Error-Code") !== "timeout") {
		return error;
	}
	const unavailable = createServiceUnavailableError("database", error);
	unavailable.notSent = response.headers.get("${DB_NOT_SENT_HEADER}") === "true";
	return unavailable;
}

function getFirstValueOrThrow(row, colName) {
	if (!(colName in row)) {
		throw new Error(\`D1_ERROR: no such column: \${colName}\`);
	}

	return row[colName] ?? null;
}

export function initializeDB(service, endpoint, requestId, traceId) {
	const correlationHeaders = {
		"Content-Type": "application/json",
		...(requestId ? { "X-Request-Id": requestId } : {}),
		...(traceId ? { "X-Trace-Id": traceId } : {}),
	};
	const db = {
		prepare(query) {
			let boundParams = [];
			const stmt = {
				__db_data: { query, params: boundParams },
				bind(...values) {
					boundParams = values.map((value) => encodeDbParam(value));
					stmt.__db_data = { query, params: boundParams };
					return stmt;
				},
				async run() {
					const response = await fetchBoundService("database", service, endpoint, {
						method: "POST",
						headers: correlationHeaders,
						body: JSON.stringify({
							method: "prepare",
							query,
							params: boundParams,
						}),
					}, DB_FETCH_TIMEOUT_MS);
					if (!response.ok) {
						throw await createDbResponseError("query", response);
					}
					return await response.json();
				},
				async all() {
					return await this.run();
				},
				async first(colName) {
					const result = await this.run();
					if (result.results.length === 0) {
						return null;
					}
					const firstRow = result.results[0];
					if (colName) {
						return getFirstValueOrThrow(firstRow, colName);
					}
					return firstRow;
				},
				async raw(options) {
					const result = await this.run();
					const rows = result.results;
					if (rows.length === 0) {
						return [];
					}
					const keys = Object.keys(rows[0]);
					const arrayRows = rows.map((row) => keys.map((key) => row[key]));
					if (options?.columnNames) {
						return [keys, ...arrayRows];
					}
					return arrayRows;
				},
			};
			return stmt;
		},
		async dump() {
			const response = await fetchBoundService("database", service, endpoint, {
				method: "POST",
				headers: correlationHeaders,
				body: JSON.stringify({
					method: "dump",
				}),
			}, DB_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				throw await createDbResponseError("dump", response);
			}
			return await response.arrayBuffer();
		},
		async batch(statements) {
			const stmts = [];
			for (const stmt of statements) {
				const stmtData = stmt.__db_data;
				if (!stmtData) {
					throw new Error("DB batch failed: statement is missing bound query data");
				}
				stmts.push(stmtData);
			}
			const response = await fetchBoundService("database", service, endpoint, {
				method: "POST",
				headers: correlationHeaders,
				body: JSON.stringify({
					method: "batch",
					statements: stmts,
				}),
			}, DB_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				throw await createDbResponseError("batch", response);
			}
			return await response.json();
		},
		async exec(query) {
			const response = await fetchBoundService("database", service, endpoint, {
				method: "POST",
				headers: correlationHeaders,
				body: JSON.stringify({
					method: "exec",
					query,
				}),
			}, DB_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				throw await createDbResponseError("exec", response);
			}
			return await response.json();
		},
		withSession() {
			return {
				prepare(query) {
					return db.prepare(query);
				},
				async batch(statements) {
					return await db.batch(statements);
				},
				getBookmark() {
					return null;
				},
			};
		},
	};

	return db;
}`;
