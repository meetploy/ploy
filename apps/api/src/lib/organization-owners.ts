import { inArray, tables } from "@meetploy/db";

import type { db } from "@meetploy/db";

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Locks organization rows in id order, so changes that could remove an
 * organization's last owner serialize without deadlocking each other.
 */
export async function lockOrganizations(
	tx: Transaction,
	organizationIds: string[],
) {
	if (organizationIds.length === 0) {
		return [];
	}
	return await tx
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			status: tables.organization.status,
		})
		.from(tables.organization)
		.where(inArray(tables.organization.id, organizationIds))
		.orderBy(tables.organization.id)
		.for("no key update");
}
