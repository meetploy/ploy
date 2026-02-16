import { executeRestore } from "@/services/restore.js";

import { db, RestoreStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export async function processRestoresJob(): Promise<void> {
	const pendingRestores = await db.query.databaseRestore.findMany({
		where: {
			status: RestoreStatus.PENDING,
		},
		with: {
			database: {
				with: {
					organization: true,
				},
			},
			snapshot: true,
		},
		orderBy: (r, { asc }) => [asc(r.createdAt)],
		limit: 1,
	});

	if (pendingRestores.length === 0) {
		return;
	}

	const restore = pendingRestores[0];
	const database = restore.database;
	const organization = database?.organization;

	if (!database || !organization) {
		logger.error("Restore missing database or organization", {
			restoreId: restore.id,
		});
		return;
	}

	logger.info("Processing restore request", {
		restoreId: restore.id,
		databaseId: database.id,
		organizationId: organization.id,
	});

	try {
		await executeRestore({
			restoreId: restore.id,
			databaseId: database.id,
			organizationId: organization.id,
			snapshotId: restore.snapshotId ?? undefined,
			targetTimestamp: restore.targetTimestamp ?? undefined,
		});
	} catch (error) {
		logger.error("Restore processing failed", {
			restoreId: restore.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
