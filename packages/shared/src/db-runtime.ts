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
export const DB_RUNTIME_CODE = `
interface DBResult {
  results: unknown[];
  success: boolean;
  meta: {
    duration: number;
    rows_read: number;
    rows_written: number;
  };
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
  exec: (query: string) => Promise<DBResult>;
}

export function initializeDB(bindingName: string, serviceUrl: string): Database {
  return {
    prepare(query: string): DBPreparedStatement {
      let boundParams: unknown[] = [];

      const stmt: DBPreparedStatement = {
        bind(...values: unknown[]) {
          boundParams = values;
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
            return firstRow[colName] ?? null;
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
      const results: DBResult[] = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },

    async exec(query: string): Promise<DBResult> {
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
  };
}
`;

/**
 * Runtime code for production environment.
 * Uses databaseId and organizationId for multi-tenant isolation.
 *
 * Function signature: initializeDB(databaseId: string, organizationId: string, serviceUrl: string)
 */
export const DB_RUNTIME_CODE_PRODUCTION = `function createServiceUnavailableError(serviceName, error, response) {
	const message = response
		? response.status === 503
			? serviceName + " service is temporarily unavailable"
			: serviceName + " service request failed"
		: serviceName + " service is temporarily unavailable";
	const serviceError = new Error(message);
	serviceError.name = "PloyServiceUnavailableError";
	serviceError.status = 503;
	serviceError.serviceName = serviceName;
	if (error !== undefined) {
		serviceError.cause = error;
	}
	return serviceError;
}

async function fetchInternalService(serviceName, serviceUrl, init) {
	let response;
	try {
		response = await fetch(serviceUrl, init);
	} catch (error) {
		throw createServiceUnavailableError(serviceName, error);
	}
	if (response.status === 503) {
		throw createServiceUnavailableError(serviceName, undefined, response);
	}
	return response;
}

export function initializeDB(databaseId, organizationId, serviceUrl) {
	return {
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
					const response = await fetchInternalService("database", serviceUrl, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							databaseId,
							organizationId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});
					if (!response.ok) {
						const errorText = await response.text();
						throw new Error(\`DB query failed: \${errorText}\`);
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
						return firstRow[colName] ?? null;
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
			const response = await fetchInternalService("database", serviceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					organizationId,
					method: "dump",
				}),
			});
			if (!response.ok) {
				throw new Error(\`DB dump failed: \${response.statusText}\`);
			}
			return await response.arrayBuffer();
		},
		async batch(statements) {
			const stmts = [];
			for (const stmt of statements) {
				const stmtData = stmt.__db_data;
				if (stmtData) {
					stmts.push(stmtData);
				}
			}
			const response = await fetchInternalService("database", serviceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					organizationId,
					method: "batch",
					statements: stmts,
				}),
			});
			if (!response.ok) {
				throw new Error(\`DB batch failed: \${response.statusText}\`);
			}
			return await response.json();
		},
		async exec(query) {
			const response = await fetchInternalService("database", serviceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					organizationId,
					method: "exec",
					query,
				}),
			});
			if (!response.ok) {
				throw new Error(\`DB exec failed: \${response.statusText}\`);
			}
			return await response.json();
		},
	};
}`;
