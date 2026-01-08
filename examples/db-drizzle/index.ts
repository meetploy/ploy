import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { migrate } from "drizzle-orm/d1/migrator";

import { users } from "./schema.js";

export default {
	async fetch(request: Request, env: { DB: D1Database }): Promise<Response> {
		const url = new URL(request.url);
		const db = drizzle(env.DB);

		// Initialize database by running migrations
		if (url.pathname === "/init") {
			// Run migrations from the bundled /bundle directory
			// Wrangler bundles migrations/*.sql and migrations/*.json as Text modules
			// which are available at /bundle/migrations/ via the Workers VFS
			await migrate(db, { migrationsFolder: "/bundle/migrations" });

			return new Response(
				JSON.stringify({
					success: true,
					message: "Database initialized",
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Insert a user using Drizzle
		if (url.pathname === "/insert" && request.method === "POST") {
			const body = await request.json();
			const { name, email } = body as { name: string; email: string };

			// Use raw D1 for INSERT OR REPLACE since Drizzle's onConflictDoUpdate isn't fully supported
			await env.DB.prepare(
				"INSERT OR REPLACE INTO users (name, email) VALUES (?, ?)",
			)
				.bind(name, email)
				.run();

			// Fetch the inserted user
			const result = await db
				.select()
				.from(users)
				.where(eq(users.email, email))
				.limit(1);

			return new Response(
				JSON.stringify({
					success: true,
					user: result[0],
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get all users using Drizzle
		if (url.pathname === "/users") {
			const allUsers = await db.select().from(users).orderBy(users.id);

			return new Response(
				JSON.stringify({
					success: true,
					users: allUsers,
					count: allUsers.length,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get first user using Drizzle
		if (url.pathname === "/first") {
			const user = await db.select().from(users).orderBy(users.id).limit(1);

			return new Response(
				JSON.stringify({
					user: user[0] || null,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get user by email using Drizzle
		if (url.pathname.startsWith("/user/")) {
			const emailParam = url.pathname.slice(6);
			const user = await db
				.select()
				.from(users)
				.where(eq(users.email, emailParam))
				.limit(1);

			return new Response(
				JSON.stringify({
					name: user[0]?.name || null,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get raw results (using raw D1 API)
		if (url.pathname === "/raw") {
			const rawResults = await env.DB.prepare(
				"SELECT id, name FROM users",
			).raw();

			return new Response(
				JSON.stringify({
					raw: rawResults,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		return new Response(
			"DB Drizzle Test Worker - Available endpoints: /init, /insert, /users, /first, /user/:email, /raw",
			{
				headers: { "Content-Type": "text/plain" },
			},
		);
	},
};

interface D1Database {
	prepare: (query: string) => D1PreparedStatement;
	exec: (query: string) => Promise<D1Result>;
	batch: <T = unknown>(
		statements: D1PreparedStatement[],
	) => Promise<D1Result<T>[]>;
}

interface D1PreparedStatement {
	bind: (...values: unknown[]) => D1PreparedStatement;
	run: <T = unknown>() => Promise<D1Result<T>>;
	all: <T = unknown>() => Promise<D1Result<T>>;
	first: <T = unknown>(colName?: string) => Promise<T | null>;
	raw: <T = unknown>() => Promise<T[][]>;
}

interface D1Result<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
}
