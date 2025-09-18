import { db } from "./db.js";
import { user } from "./schema.js";

async function seed() {
	console.log("Seeding database...");

	// Create a test user for development
	await db()
		.insert(user)
		.values({
			name: "Test User",
			email: "test@example.com",
			emailVerified: true,
			githubUsername: "testuser",
		})
		.onConflictDoNothing();

	console.log("Database seeded successfully!");
}

seed().catch((error) => {
	console.error("Error seeding database:", error);
	process.exit(1);
});
