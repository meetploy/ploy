/**
 * Drizzle ORM integration for D1.
 */

import { drizzle } from "drizzle-orm/d1";

import type { D1Database } from "@meetploy/types";
import type { DrizzleD1Database } from "drizzle-orm/d1";

/**
 * Create a Drizzle instance from a D1 database binding.
 *
 * @param d1 - The D1 database binding from env
 * @param schema - Optional Drizzle schema for typed queries
 * @returns A Drizzle D1 database instance
 *
 * @example
 * ```typescript
 * import { createDrizzle } from "@meetploy/worker/db";
 * import * as schema from "./schema.js";
 *
 * const db = createDrizzle(env.DB, schema);
 * const users = await db.select().from(schema.users);
 * ```
 */
export function createDrizzle<
	TSchema extends Record<string, unknown> = Record<string, never>,
>(d1: D1Database, schema?: TSchema): DrizzleD1Database<TSchema> {
	// Cast to any to bridge between Ploy's D1Database and Drizzle's expected type

	return drizzle(d1 as any, { schema }) as DrizzleD1Database<TSchema>;
}

/**
 * State factory for Drizzle D1 integration.
 * Use with `.state()` to make Drizzle available in all handlers.
 *
 * @param binding - The name of the D1 binding in your env (e.g., "DB")
 * @param schema - Optional Drizzle schema for typed queries
 * @returns A state factory that provides `db` in handler context
 *
 * @example
 * ```typescript
 * import { ploy, withDrizzle } from "@meetploy/worker";
 * import * as schema from "./schema.js";
 *
 * const app = ploy<Env>()
 *   .state(withDrizzle("DB", schema))
 *   .get("/users", { response: usersSchema }, async (ctx) => {
 *     // ctx.state.db is typed with your schema
 *     const users = await ctx.state.db.select().from(schema.users);
 *     return { users };
 *   });
 * ```
 */
export function withDrizzle<
	TBinding extends string,
	TSchema extends Record<string, unknown> = Record<string, never>,
>(
	binding: TBinding,
	schema?: TSchema,
): <TEnv extends Record<string, unknown>>(ctx: {
	env: TEnv;
	request: Request;
}) => { db: DrizzleD1Database<TSchema> } {
	return <TEnv extends Record<string, unknown>>(ctx: { env: TEnv }) => ({
		db: createDrizzle(
			(ctx.env as Record<string, unknown>)[binding] as D1Database,
			schema,
		),
	});
}

export type { DrizzleD1Database };
