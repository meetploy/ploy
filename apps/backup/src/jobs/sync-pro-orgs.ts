import {
	isProcessRunning,
	startBackupProcess,
	stopBackupProcess,
} from "@/services/process-manager.js";

import { BackupStatus, db, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export async function syncProOrgsJob(): Promise<void> {
	const databases = await db.query.database.findMany({
		columns: { organizationId: true },
	});
	const organizationIds = Array.from(
		new Set(databases.map((database) => database.organizationId)),
	);

	if (organizationIds.length === 0) {
		if (isProcessRunning()) {
			logger.info("Stopping global backup process because no databases exist");
			await stopBackupProcess();
		}
	} else if (!isProcessRunning()) {
		logger.info("Starting global backup process", {
			organizationCount: organizationIds.length,
			databaseCount: databases.length,
		});
		await startBackupProcess();
	}

	const backupStatus = isProcessRunning()
		? BackupStatus.ACTIVE
		: BackupStatus.INACTIVE;

	if (organizationIds.length > 0) {
		await db
			.insert(tables.organizationBackup)
			.values(
				organizationIds.map((organizationId) => ({
					organizationId,
					status: backupStatus,
				})),
			)
			.onConflictDoUpdate({
				target: tables.organizationBackup.organizationId,
				set: {
					status: backupStatus,
					updatedAt: new Date(),
				},
			});
	}

	const trackedBackups = await db.query.organizationBackup.findMany({
		columns: { organizationId: true },
	});
	const activeOrganizationIds = new Set(organizationIds);

	for (const backup of trackedBackups) {
		if (!activeOrganizationIds.has(backup.organizationId)) {
			await db
				.update(tables.organizationBackup)
				.set({
					status: BackupStatus.INACTIVE,
					processId: null,
				})
				.where(
					eq(tables.organizationBackup.organizationId, backup.organizationId),
				);
		}
	}
}
