import { listSnapshots } from "@/services/restore.js";

import { BackupStatus, db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export async function collectSnapshotsJob(): Promise<void> {
	const activeBackups = await db.query.organizationBackup.findMany({
		where: {
			status: BackupStatus.ACTIVE,
		},
		with: {
			organization: {
				with: {
					databases: true,
				},
			},
		},
	});

	for (const backup of activeBackups) {
		const databases = backup.organization?.databases || [];

		for (const database of databases) {
			try {
				const snapshots = listSnapshots(backup.organizationId, database.id);

				if (snapshots.length === 0) {
					continue;
				}

				const existingSnapshots =
					await db.query.databaseBackupSnapshot.findMany({
						where: { databaseId: database.id },
						columns: { generation: true, walIndex: true },
					});

				const existingSet = new Set(
					existingSnapshots.map((s) => `${s.generation}:${s.walIndex}`),
				);

				const newSnapshots = snapshots.filter(
					(s) => !existingSet.has(`${s.generation}:${s.index}`),
				);

				if (newSnapshots.length > 0) {
					await db.insert(tables.databaseBackupSnapshot).values(
						newSnapshots.map((s) => ({
							databaseId: database.id,
							generation: s.generation,
							walIndex: s.index,
							sizeBytes: s.size,
							createdAt: s.created,
						})),
					);

					logger.debug("Collected new snapshots", {
						databaseId: database.id,
						count: newSnapshots.length,
					});
				}
			} catch (error) {
				logger.error("Failed to collect snapshots for database", {
					databaseId: database.id,
					organizationId: backup.organizationId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
}
