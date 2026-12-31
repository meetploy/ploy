import { activatedAtForNewOrganization } from "@/lib/billing.js";

import { db, OrganizationRole, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

/**
 * Gives a user without any organization a "Default Organization" they own.
 * Serialized per user so concurrent sign-in callbacks cannot create two.
 */
export async function ensureDefaultOrganization(
	userId: string,
): Promise<string> {
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtextextended(${`default-organization:${userId}`}, 0))`,
		);

		const existing = await tx.query.userOrganization.findFirst({
			where: { userId },
			columns: { organizationId: true },
		});
		if (existing) {
			return existing.organizationId;
		}

		const activatedAt = await activatedAtForNewOrganization(tx, userId);
		const [organization] = await tx
			.insert(tables.organization)
			.values({ name: "Default Organization", activatedAt })
			.returning({ id: tables.organization.id });

		await tx.insert(tables.userOrganization).values({
			userId,
			organizationId: organization.id,
			role: OrganizationRole.OWNER,
		});

		logger.info("Created default organization for new user", {
			userId,
			organizationId: organization.id,
		});

		return organization.id;
	});
}
