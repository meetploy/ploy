import { hashPassword } from "better-auth/crypto";

import { closeRedisClient } from "@meetploy/cache";

import {
	closeDatabase,
	db,
	OrganizationPlan,
	OrganizationRole,
	tables,
} from "./index.js";
import { assertLocalSeedEnvironment } from "./seed-environment.js";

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
	assertLocalSeedEnvironment();
	try {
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

		await upsert(tables.account, {
			id: "test-account-id",
			providerId: "credential",
			accountId: "test-user-id",
			userId: "test-user-id",
			password: await hashPassword("ploy-local-password"),
			accessToken: null,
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
			repositoryId: null,
			deploymentUrl: "test-example-project",
		});

		await upsert(
			tables.inviteCode,
			{
				id: "test-invite-code-id",
				code: "555",
			},
			"code",
		);

		process.stdout.write(
			"Local login: admin@example.com / ploy-local-password\n",
		);
	} finally {
		await closeDatabase();
		closeRedisClient();
	}
}

void seed();
