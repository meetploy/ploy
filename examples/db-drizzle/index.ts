import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import type { D1Database, Ploy } from "@meetploy/types";

import { users } from "./schema.js";

interface Env {
	DB: D1Database;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const db = drizzle(env.DB);

		// Initialize database with users table
		if (url.pathname === "/init") {
			await env.DB.exec(
				`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, created_at INTEGER)`,
			);

			return new Response(
				JSON.stringify({ success: true, message: "Database initialized" }),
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
} satisfies Ploy<Env>;
