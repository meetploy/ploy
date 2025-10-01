import { eq } from "drizzle-orm";

import { redisClient } from "@doku/cache";

import { closeCachedDatabase, closeDatabase, db, tables } from "./index.js";

import type { PgTable } from "drizzle-orm/pg-core";

/**
 * Universal upsert function that handles inserting data with conflict resolution
 * @param table The table to insert into
 * @param values The values to insert (single object or array of objects)
 * @param uniqueKey The column name that serves as the unique identifier (usually 'id')
 * @returns The result of the insert operation
 */
async function upsert<T extends Record<string, any>>(
	table: PgTable<any>,
	values: T,
	uniqueKey = "id",
) {
	return await db
		.insert(table)
		.values(values)
		.onConflictDoUpdate({
			target: table[uniqueKey as keyof typeof table] as any,
			set: values,
		});
}

async function seed() {
	// Insert installation record for self-hosted tracking
	await upsert(tables.installation, {
		id: "self-hosted-installation",
		uuid: "00000000-0000-0000-0000-000000000000", // Fixed UUID for seeding
		type: "self-host",
	});

	// Insert user
	await upsert(tables.user, {
		id: "test-user-id",
		name: "Test User",
		email: "admin@example.com",
		emailVerified: true,
		onboardingCompleted: true,
	});

	// Insert account (GitHub OAuth)
	await upsert(tables.account, {
		id: "test-account-id",
		providerId: "github",
		accountId: "github-user-123",
		userId: "test-user-id",
		accessToken: "gho_example_token",
	});

	// Insert organization
	await upsert(tables.organization, {
		id: "test-org-id",
		name: "Test Organization",
	});

	// Insert user organization relationship
	await upsert(tables.userOrganization, {
		id: "test-user-org-id",
		userId: "test-user-id",
		organizationId: "test-org-id",
	});

	// Insert project
	await upsert(tables.project, {
		id: "test-project-id",
		name: "Documentation Project",
		organizationId: "test-org-id",
		description: "A sample documentation project",
	});

	// Insert repository
	await upsert(tables.repository, {
		id: "test-repo-id",
		githubId: 123456789,
		name: "docs-repo",
		fullName: "testuser/docs-repo",
		description: "Sample documentation repository",
		url: "https://github.com/testuser/docs-repo",
		cloneUrl: "https://github.com/testuser/docs-repo.git",
		sshUrl: "git@github.com:testuser/docs-repo.git",
		userId: "test-user-id",
	});

	// Link repository to project
	await db
		.update(tables.project)
		.set({ repositoryId: "test-repo-id" })
		.where(eq(tables.project.id, "test-project-id"));

	// Insert sample repository file
	await upsert(tables.repositoryFile, {
		id: "test-file-id",
		repositoryId: "test-repo-id",
		path: "docs/getting-started.mdx",
		name: "getting-started.mdx",
		sha: "abc123def456",
		content: "# Getting Started\n\nWelcome to our documentation!",
		lastModified: new Date(),
	});

	// Cleanup all connections
	await Promise.all([closeDatabase(), closeCachedDatabase()]);

	await redisClient.quit();
}

void seed();
