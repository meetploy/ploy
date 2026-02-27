/**
 * Raw DB query helpers for when you need direct SQL access.
 */

import type { DBDatabase, DBResult } from "@meetploy/types";

/**
 * Type-safe raw DB query helpers.
 */
export interface RawDBHelpers {
	/**
	 * Execute a raw SQL query with typed results.
	 *
	 * @example
	 * ```typescript
	 * const users = await ctx.state.rawDb.query<User>(
	 *   "SELECT * FROM users WHERE active = ?",
	 *   true
	 * );
	 * ```
	 */
	query: <T = unknown>(
		sql: string,
		...bindings: unknown[]
	) => Promise<DBResult<T>>;

	/**
	 * Execute a raw SQL query and return the first row.
	 *
	 * @example
	 * ```typescript
	 * const user = await ctx.state.rawDb.first<User>(
	 *   "SELECT * FROM users WHERE id = ?",
	 *   userId
	 * );
	 * ```
	 */
	first: <T = unknown>(
		sql: string,
		...bindings: unknown[]
	) => Promise<T | null>;

	/**
	 * Execute a raw SQL statement (INSERT/UPDATE/DELETE).
	 *
	 * @example
	 * ```typescript
	 * await ctx.state.rawDb.execute(
	 *   "UPDATE users SET name = ? WHERE id = ?",
	 *   newName,
	 *   userId
	 * );
	 * ```
	 */
	execute: (sql: string, ...bindings: unknown[]) => Promise<DBResult>;

	/**
	 * Run multiple statements in a batch.
	 *
	 * @example
	 * ```typescript
	 * const results = await ctx.state.rawDb.batch([
	 *   { sql: "INSERT INTO users (name) VALUES (?)", bindings: ["Alice"] },
	 *   { sql: "INSERT INTO users (name) VALUES (?)", bindings: ["Bob"] },
	 * ]);
	 * ```
	 */
	batch: <T = unknown>(
		statements: Array<{ sql: string; bindings?: unknown[] }>,
	) => Promise<DBResult<T>[]>;

	/**
	 * Get the underlying DBDatabase binding for advanced operations.
	 */
	raw: DBDatabase;
}

/**
 * Create raw DB helpers from a DBDatabase binding.
 *
 * @param db - The database binding from env
 * @returns Raw DB helper functions
 *
 * @example
 * ```typescript
 * import { createRawDB } from "@meetploy/start/db";
 *
 * const rawDb = createRawDB(env.DB);
 * const count = await rawDb.first<{ count: number }>("SELECT COUNT(*) as count FROM users");
 * ```
 */
export function createRawDB(db: DBDatabase): RawDBHelpers {
	return {
		async query<T>(sql: string, ...bindings: unknown[]): Promise<DBResult<T>> {
			return await db
				.prepare(sql)
				.bind(...bindings)
				.all<T>();
		},

		async first<T>(sql: string, ...bindings: unknown[]): Promise<T | null> {
			return await db
				.prepare(sql)
				.bind(...bindings)
				.first<T>();
		},

		async execute(sql: string, ...bindings: unknown[]): Promise<DBResult> {
			return await db
				.prepare(sql)
				.bind(...bindings)
				.run();
		},

		async batch<T>(
			statements: Array<{ sql: string; bindings?: unknown[] }>,
		): Promise<DBResult<T>[]> {
			const prepared = statements.map((s) =>
				s.bindings ? db.prepare(s.sql).bind(...s.bindings) : db.prepare(s.sql),
			);
			return await db.batch<T>(prepared);
		},

		raw: db,
	};
}

/**
 * State factory for raw DB integration.
 * Use with `.state()` to make raw DB helpers available in all handlers.
 *
 * @param binding - The name of the database binding in your env (e.g., "DB")
 * @returns A state factory that provides `rawDb` in handler context
 *
 * @example
 * ```typescript
 * import { ploy, withRawDB } from "@meetploy/start";
 *
 * const app = ploy<Env>()
 *   .state(withRawDB("DB"))
 *   .get("/count", { response: countSchema }, async (ctx) => {
 *     const result = await ctx.state.rawDb.first<{ count: number }>(
 *       "SELECT COUNT(*) as count FROM users"
 *     );
 *     return { count: result?.count ?? 0 };
 *   });
 * ```
 */
export function withRawDB(binding: string): (ctx: {
	env: Record<string, unknown>;
	request: Request;
}) => {
	rawDb: RawDBHelpers;
} {
	return (ctx: { env: Record<string, unknown> }) => ({
		rawDb: createRawDB(ctx.env[binding] as DBDatabase),
	});
}
