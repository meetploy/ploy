import type { D1Database, D1PreparedStatement, D1Result } from "@/d1-types.js";

class D1PreparedStatementImpl implements D1PreparedStatement {
	private params: unknown[] = [];

	constructor(
		private query: string,
		private projectId: string,
		private d1Service: {
			fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
		},
	) {}

	bind(...values: unknown[]): D1PreparedStatement {
		this.params = values;
		return this;
	}

	async run<T = unknown>(): Promise<D1Result<T>> {
		return await (this.execute() as Promise<D1Result<T>>);
	}

	async all<T = unknown>(): Promise<D1Result<T>> {
		return await (this.execute() as Promise<D1Result<T>>);
	}

	async first<T = unknown>(colName?: string): Promise<T | null> {
		const result = await this.execute();
		if (result.results.length === 0) {
			return null;
		}

		const firstRow = result.results[0] as Record<string, unknown>;
		if (colName) {
			return (firstRow[colName] as T) ?? null;
		}
		return firstRow as T;
	}

	async raw<T = unknown>(options?: { columnNames?: boolean }): Promise<T[][]> {
		const result = await this.execute();
		const rows = result.results as Record<string, unknown>[];

		if (rows.length === 0) {
			return [];
		}

		const keys = Object.keys(rows[0]);
		const arrayRows = rows.map((row) => keys.map((key) => row[key])) as T[][];

		if (options?.columnNames) {
			return [keys as unknown as T[], ...arrayRows];
		}

		return arrayRows;
	}

	private async execute(): Promise<D1Result> {
		const response = await this.d1Service.fetch("http://d1/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				projectId: this.projectId,
				method: "prepare",
				query: this.query,
				params: this.params,
			}),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`D1 query failed: ${errorText}`);
		}

		return await response.json();
	}
}

export class D1DatabaseImpl implements D1Database {
	constructor(
		private projectId: string,
		private d1Service: {
			fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
		},
	) {}

	prepare(query: string): D1PreparedStatement {
		return new D1PreparedStatementImpl(query, this.projectId, this.d1Service);
	}

	async dump(): Promise<ArrayBuffer> {
		const response = await this.d1Service.fetch("http://d1/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				projectId: this.projectId,
				method: "dump",
			}),
		});

		if (!response.ok) {
			throw new Error(`D1 dump failed: ${response.statusText}`);
		}

		return await response.arrayBuffer();
	}

	async batch<T = unknown>(
		statements: D1PreparedStatement[],
	): Promise<D1Result<T>[]> {
		const stmts = statements.map((stmt) => {
			const impl = stmt as D1PreparedStatementImpl;

			return {
				query: (impl as any).query,
				params: (impl as any).params,
			};
		});

		const response = await this.d1Service.fetch("http://d1/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				projectId: this.projectId,
				method: "batch",
				statements: stmts,
			}),
		});

		if (!response.ok) {
			throw new Error(`D1 batch failed: ${response.statusText}`);
		}

		return await response.json();
	}

	async exec(query: string): Promise<D1Result> {
		const response = await this.d1Service.fetch("http://d1/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				projectId: this.projectId,
				method: "exec",
				query,
			}),
		});

		if (!response.ok) {
			throw new Error(`D1 exec failed: ${response.statusText}`);
		}

		return await response.json();
	}
}

export function createD1Binding(
	projectId: string,
	d1Service: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): D1Database {
	return new D1DatabaseImpl(projectId, d1Service);
}
