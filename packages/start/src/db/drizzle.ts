/**
 * Drizzle ORM integration for the DB service.
 */

import { defineRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import type { Database } from "@meetploy/types";
import type {
	EmptyRelations,
	ExtractTablesFromSchema,
	ExtractTablesWithRelations,
} from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";

type SchemaRelations<TSchema extends Record<string, unknown>> =
	ExtractTablesWithRelations<EmptyRelations, ExtractTablesFromSchema<TSchema>>;

/**
 * Create a Drizzle instance from a database binding.
 *
 * @param db - The database binding from env
 * @param schema - Optional Drizzle schema for typed queries
 * @returns A Drizzle database instance
 *
 * @example
 * ```typescript
 * import { createDrizzle } from "@meetploy/start/db";
 * import * as schema from "./schema.js";
 *
 * const db = createDrizzle(env.DB, schema);
 * const users = await db.select().from(schema.users);
 * ```
 */
export function createDrizzle<
	TSchema extends Record<string, unknown> = Record<string, never>,
>(db: Database, schema?: TSchema): DrizzleD1Database<SchemaRelations<TSchema>> {
	return drizzle(db, {
		relations: defineRelations(schema ?? ({} as TSchema)),
	});
}

/**
 * State factory for Drizzle integration.
 * Use with `.state()` to make Drizzle available in all handlers.
 *
 * @param binding - The name of the database binding in your env (e.g., "DB")
 * @param schema - Optional Drizzle schema for typed queries
 * @returns A state factory that provides `db` in handler context
 *
 * @example
 * ```typescript
 * import { ploy, withDrizzle } from "@meetploy/start";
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
	TSchema extends Record<string, unknown> = Record<string, never>,
>(
	binding: string,
	schema?: TSchema,
): (ctx: { env: unknown; request: Request }) => {
	db: DrizzleD1Database<SchemaRelations<TSchema>>;
} {
	return (ctx: { env: unknown }) => ({
		db: createDrizzle((ctx.env as Record<string, Database>)[binding], schema),
	});
}

export type { DrizzleD1Database };
