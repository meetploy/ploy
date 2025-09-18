import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

import { relations } from "./relations.js";

let client: Client | null = null;
let dbInstance: ReturnType<typeof drizzle> | null = null;

export function db() {
	if (!dbInstance) {
		client = new Client({
			connectionString:
				process.env.DATABASE_URL || "postgres://postgres:pw@localhost:5432/db",
		});

		void client.connect();

		dbInstance = drizzle({
			client,
			casing: "snake_case",
			relations,
		});
	}

	return dbInstance;
}

export async function closeDatabase(): Promise<void> {
	try {
		if (client) {
			await client.end();
			console.log("Database connection closed");
		}
	} catch (error) {
		console.error("Error closing database connection", error);
		throw error;
	}
}
