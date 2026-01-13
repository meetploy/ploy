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

interface DBDatabase {
  prepare: (query: string) => DBPreparedStatement;
  dump: () => Promise<ArrayBuffer>;
  batch: (statements: DBPreparedStatement[]) => Promise<DBResult[]>;
  exec: (query: string) => Promise<DBResult>;
}

export function initializeDB(bindingName: string, serviceUrl: string): DBDatabase {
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
