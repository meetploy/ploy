import type { Ploy } from "@meetploy/types";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Log for testing that console.log output is forwarded from workerd
		// eslint-disable-next-line no-console
		console.log("PLOY_CONSOLE_TEST: handling request", url.pathname);

		// Initialize database with a users table
		if (url.pathname === "/init") {
			await env.DB.exec(`
				CREATE TABLE IF NOT EXISTS users (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL,
					email TEXT UNIQUE NOT NULL,
					created_at INTEGER DEFAULT (strftime('%s', 'now'))
				)
			`);

			return new Response(
				JSON.stringify({ success: true, message: "Database initialized" }),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Insert a user
		if (url.pathname === "/insert" && request.method === "POST") {
			const body = await request.json();
			const { name, email } = body as { name: string; email: string };

			const result = await env.DB.prepare(
				"INSERT OR REPLACE INTO users (name, email) VALUES (?, ?)",
			)
				.bind(name, email)
				.run();

			return new Response(
				JSON.stringify({
					success: result.success,
					meta: result.meta,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get all users
		if (url.pathname === "/users") {
			const result = await env.DB.prepare(
				"SELECT * FROM users ORDER BY id",
			).all();

			return new Response(
				JSON.stringify({
					success: result.success,
					users: result.results,
					count: result.results.length,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get first user
		if (url.pathname === "/first") {
			const user = await env.DB.prepare(
				"SELECT * FROM users ORDER BY id",
			).first();

			return new Response(
				JSON.stringify({
					user,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get user by email (test first with column name)
		if (url.pathname.startsWith("/user/")) {
			const email = url.pathname.slice(6);
			const userName = await env.DB.prepare(
				"SELECT name FROM users WHERE email = ?",
			)
				.bind(email)
				.first("name");

			return new Response(
				JSON.stringify({
					name: userName,
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		// Get raw results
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

		// Batch operations
		if (url.pathname === "/batch" && request.method === "POST") {
			const statements = [
				env.DB.prepare(
					"INSERT OR REPLACE INTO users (name, email) VALUES (?, ?)",
				).bind("Batch User 1", "batch1@example.com"),
				env.DB.prepare(
					"INSERT OR REPLACE INTO users (name, email) VALUES (?, ?)",
				).bind("Batch User 2", "batch2@example.com"),
			];

			const results = await env.DB.batch(statements);

			return new Response(
				JSON.stringify({
					success: true,
					results: results.map((r) => ({ success: r.success, meta: r.meta })),
				}),
				{
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		return new Response(
			"DB Test Worker - Available endpoints: /init, /insert, /users, /first, /user/:email, /raw, /batch",
			{
				headers: { "Content-Type": "text/plain" },
			},
		);
	},
} satisfies Ploy<PloyEnv>;
