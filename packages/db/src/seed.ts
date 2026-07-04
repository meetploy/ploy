import { eq } from "drizzle-orm";

import { redisClient, streamsRedisClient } from "@meetploy/cache";

import {
	closeDatabase,
	db,
	OrganizationPlan,
	OrganizationRole,
	tables,
} from "./index.js";

import type { PgTable, TableConfig } from "drizzle-orm/pg-core";

/**
 * Universal upsert function that handles inserting data with conflict resolution
 * @param table The table to insert into
 * @param values The values to insert (single object or array of objects)
 * @param uniqueKey The column name that serves as the unique identifier (usually 'id')
 * @returns The result of the insert operation
 */

async function upsert<T extends TableConfig>(
	table: PgTable<T>,

	values: any,
	uniqueKey = "id",
) {
	return await db

		.insert(table)
		// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
		.values(values)
		.onConflictDoUpdate({
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
			target: table[uniqueKey as keyof typeof table] as any,
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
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
		plan: OrganizationPlan.PRO,
	});

	// Insert user organization relationship
	await upsert(tables.userOrganization, {
		id: "test-user-org-id",
		userId: "test-user-id",
		organizationId: "test-org-id",
		role: OrganizationRole.OWNER,
	});

	// Insert project
	await upsert(tables.project, {
		id: "test-project-id",
		name: "Sample Project",
		organizationId: "test-org-id",
		description: "A sample project",
		deploymentUrl: "test-example-project",
	});

	// Insert repository
	await upsert(tables.repository, {
		id: "test-repo-id",
		githubId: 123456789,
		name: "docs-repo",
		fullName: "testuser/docs-repo",
		description: "Sample repository",
		url: "https://github.com/testuser/docs-repo",
		cloneUrl: "https://github.com/testuser/docs-repo.git",
		sshUrl: "git@github.com:testuser/docs-repo.git",
		userId: "test-user-id",
	});

	await upsert(
		tables.inviteCode,
		{
			id: "test-invite-code-id",
			code: "555",
		},
		"code",
	);

	// Link repository to project
	await db
		.update(tables.project)
		.set({ repositoryId: "test-repo-id" })
		.where(eq(tables.project.id, "test-project-id"));

	// Cleanup all connections. Both redis clients must be quit or their open
	// sockets keep the process alive and `pnpm seed` never exits (hanging CI).
	await closeDatabase();

	await Promise.all([redisClient.quit(), streamsRedisClient.quit()]);
}

void seed();
