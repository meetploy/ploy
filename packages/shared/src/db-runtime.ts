/**
 * Database Runtime Code
 *
 * This module provides the runtime code strings that get injected into workers
 * to enable database bindings. The code communicates with a DB service via HTTP.
 *
 * There are two variants:
 * - Emulator: Uses bindingName to identify the database (for local dev)
 * - Production: Uses databaseId + organizationId for multi-tenant isolation
 */

/**
 * Runtime code for the emulator environment.
 * Uses bindingName to identify the database.
 *
 * Function signature: initializeDB(bindingName: string, serviceUrl: string)
 */
import { SERVICE_UNAVAILABLE_RUNTIME_CODE } from "./service-unavailable-runtime.js";

export const DB_RUNTIME_CODE = `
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
          boundParams = values;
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
            const errorText = await response.text();
            throw new Error("DB query failed: " + errorText);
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
        throw new Error("DB dump failed: " + response.statusText);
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
        throw new Error("DB batch failed: " + response.statusText);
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
        throw new Error("DB exec failed: " + response.statusText);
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
 * Uses databaseId and organizationId for multi-tenant isolation.
 *
 * Function signature: initializeDB(databaseId: string, organizationId: string, serviceUrl: string)
 */
export const DB_RUNTIME_CODE_PRODUCTION = `${SERVICE_UNAVAILABLE_RUNTIME_CODE}

const DB_COMPONENT = "db-runtime/production";
const DB_FETCH_TIMEOUT_MS = Number(
	(typeof process !== "undefined" && process?.env?.PLOY_DB_FETCH_TIMEOUT_MS) ||
		"10000",
);

function isDbTimeoutError(error) {
	return error?.name === "TimeoutError" || error?.name === "AbortError";
}

async function dbRequest(serviceUrl, operation, body) {
	try {
		return await fetchInternalService(
			"database",
			serviceUrl,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
			DB_FETCH_TIMEOUT_MS,
		);
	} catch (error) {
		const cause = error instanceof Error && "cause" in error ? error.cause : undefined;
		if (isDbTimeoutError(cause) || isDbTimeoutError(error)) {
			throw new Error(
				"[" +
					DB_COMPONENT +
					"] " +
					operation +
					" timed out after " +
					DB_FETCH_TIMEOUT_MS +
					"ms while calling " +
					serviceUrl,
			);
		}
		const message =
			error instanceof Error ? error.message : String(error ?? "unknown error");
		throw new Error(
			"[" + DB_COMPONENT + "] " + operation + " request failed: " + message,
		);
	}
}

function getFirstValueOrThrow(row, colName) {
	if (!(colName in row)) {
		throw new Error(\`D1_ERROR: no such column: \${colName}\`);
	}

	return row[colName] ?? null;
}

export function initializeDB(databaseId, organizationId, serviceUrl) {
	const db = {
		prepare(query) {
			let boundParams = [];
			const stmt = {
				__db_data: { query, params: boundParams },
				bind(...values) {
					boundParams = values;
					stmt.__db_data = { query, params: boundParams };
					return stmt;
				},
				async run() {
					const response = await dbRequest(serviceUrl, "prepare.run", {
						databaseId,
						organizationId,
						method: "prepare",
						query,
						params: boundParams,
					});
					if (!response.ok) {
						const errorText = await response.text();
						throw new Error(
							"[" + DB_COMPONENT + "] DB query failed: " + errorText,
						);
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
			const response = await dbRequest(serviceUrl, "dump", {
				databaseId,
				organizationId,
				method: "dump",
			});
			if (!response.ok) {
				throw new Error(
					"[" + DB_COMPONENT + "] DB dump failed: " + response.statusText,
				);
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
			const response = await dbRequest(serviceUrl, "batch", {
				databaseId,
				organizationId,
				method: "batch",
				statements: stmts,
			});
			if (!response.ok) {
				throw new Error(
					"[" + DB_COMPONENT + "] DB batch failed: " + response.statusText,
				);
			}
			return await response.json();
		},
		async exec(query) {
			const response = await dbRequest(serviceUrl, "exec", {
				databaseId,
				organizationId,
				method: "exec",
				query,
			});
			if (!response.ok) {
				throw new Error(
					"[" + DB_COMPONENT + "] DB exec failed: " + response.statusText,
				);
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
