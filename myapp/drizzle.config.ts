import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "postgresql",
	schema: "./src/lib/schema.ts",
	out: "./drizzle",
	dbCredentials: {
		url:
			process.env.DATABASE_URL || "postgres://postgres:pw@localhost:5433/myapp",
	},
});
