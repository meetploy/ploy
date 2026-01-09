import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm/sql";

import migration0000 from "./migrations/0000_mute_calypso.sql";
import journal from "./migrations/meta/_journal.json";
import { users } from "./schema.js";

// Import migration files directly as text modules
// These are bundled by wrangler with find_additional_modules and rules

// Map of migration files by tag
const migrations: Record<string, string> = {
	"0000_mute_calypso": migration0000,
};

// Custom migration function that works with imported text modules
// instead of fs.readFileSync (which doesn't work with dynamic worker loader)
async function runMigrations(db: ReturnType<typeof drizzle>) {
	const migrationsTable = "__drizzle_migrations";

	// Create migrations table if not exists
	await db.run(sql`
		CREATE TABLE IF NOT EXISTS ${sql.identifier(migrationsTable)} (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			hash TEXT NOT NULL,
			created_at INTEGER
		)
	`);

	// Get last applied migration
	const dbMigrations = await db
		.select()
		.from(sql`${sql.identifier(migrationsTable)}`)
		.orderBy(sql`created_at DESC`)
		.limit(1);

	const lastDbMigration = dbMigrations[0] as
		| { id: number; hash: string; created_at: number }
		| undefined;

	const stmts: ReturnType<typeof db.run>[] = [];

	for (const entry of (journal as { entries: JournalEntry[] }).entries) {
		// Skip if already applied
		if (lastDbMigration && lastDbMigration.created_at >= entry.when) {
			continue;
		}

		const migrationSql = migrations[entry.tag];
		if (!migrationSql) {
			throw new Error(`Migration file not found for tag: ${entry.tag}`);
		}

		// Split by statement breakpoint and execute each statement
		const statements = migrationSql.split("--> statement-breakpoint");
		for (const stmt of statements) {
			const trimmed = stmt.trim();
			if (trimmed) {
				stmts.push(db.run(sql.raw(trimmed)));
			}
		}

		// Record the migration
		const hash = await hashString(migrationSql);
		stmts.push(
			db.run(
				sql`INSERT INTO ${sql.identifier(migrationsTable)} (hash, created_at) VALUES (${hash}, ${entry.when})`,
			),
		);
	}

	if (stmts.length > 0) {
		// Execute all statements in order
		for (const stmt of stmts) {
			await stmt;
		}
	}
}

interface JournalEntry {
	idx: number;
	version: string;
	when: number;
	tag: string;
	breakpoints: boolean;
}

async function hashString(str: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(str);
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default {
	async fetch(request: Request, env: { DB: D1Database }): Promise<Response> {
		const url = new URL(request.url);
		const db = drizzle(env.DB);

		// Initialize database by running migrations
		if (url.pathname === "/init") {
			await runMigrations(db);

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
