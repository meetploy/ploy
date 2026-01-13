/**
 * Raw D1 query helpers for when you need direct SQL access.
 */

import type { D1Database, D1Result } from "@meetploy/types";

/**
 * Type-safe raw D1 query helpers.
 */
export interface RawD1Helpers {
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
	) => Promise<D1Result<T>>;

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
	execute: (sql: string, ...bindings: unknown[]) => Promise<D1Result>;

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
	) => Promise<D1Result<T>[]>;

	/**
	 * Get the underlying D1Database binding for advanced operations.
	 */
	raw: D1Database;
}

/**
 * Create raw D1 helpers from a D1Database binding.
 *
 * @param d1 - The D1 database binding from env
 * @returns Raw D1 helper functions
 *
 * @example
 * ```typescript
 * import { createRawD1 } from "@meetploy/worker/db";
 *
 * const rawDb = createRawD1(env.DB);
 * const count = await rawDb.first<{ count: number }>("SELECT COUNT(*) as count FROM users");
 * ```
 */
export function createRawD1(d1: D1Database): RawD1Helpers {
	return {
		async query<T>(sql: string, ...bindings: unknown[]): Promise<D1Result<T>> {
			return await d1
				.prepare(sql)
				.bind(...bindings)
				.all<T>();
		},

		async first<T>(sql: string, ...bindings: unknown[]): Promise<T | null> {
			return await d1
				.prepare(sql)
				.bind(...bindings)
				.first<T>();
		},

		async execute(sql: string, ...bindings: unknown[]): Promise<D1Result> {
			return await d1
				.prepare(sql)
				.bind(...bindings)
				.run();
		},

		async batch<T>(
			statements: Array<{ sql: string; bindings?: unknown[] }>,
		): Promise<D1Result<T>[]> {
			const prepared = statements.map((s) =>
				s.bindings ? d1.prepare(s.sql).bind(...s.bindings) : d1.prepare(s.sql),
			);
			return await d1.batch<T>(prepared);
		},

		raw: d1,
	};
}

/**
 * State factory for raw D1 integration.
 * Use with `.state()` to make raw D1 helpers available in all handlers.
 *
 * @param binding - The name of the D1 binding in your env (e.g., "DB")
 * @returns A state factory that provides `rawDb` in handler context
 *
 * @example
 * ```typescript
 * import { ploy, withRawD1 } from "@meetploy/worker";
 *
 * const app = ploy<Env>()
 *   .state(withRawD1("DB"))
 *   .get("/count", { response: countSchema }, async (ctx) => {
 *     const result = await ctx.state.rawDb.first<{ count: number }>(
 *       "SELECT COUNT(*) as count FROM users"
 *     );
 *     return { count: result?.count ?? 0 };
 *   });
 * ```
 */
export function withRawD1<TBinding extends string>(
	binding: TBinding,
): <TEnv extends Record<string, unknown>>(ctx: {
	env: TEnv;
	request: Request;
}) => { rawDb: RawD1Helpers } {
	return <TEnv extends Record<string, unknown>>(ctx: { env: TEnv }) => ({
		rawDb: createRawD1(
			(ctx.env as Record<string, unknown>)[binding] as D1Database,
		),
	});
}
