import { listLtxFiles } from "@/services/restore.js";

import { BackupStatus, db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

interface LtxFile {
	minTxId: number;
	maxTxId: number;
	size: number;
	created: Date;
}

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
		const databases = backup.organization?.databases ?? [];

		for (const database of databases) {
			try {
				const ltxFiles = listLtxFiles(
					backup.organizationId,
					database.id,
				) as LtxFile[];

				if (ltxFiles.length === 0) {
					continue;
				}

				const existingSnapshots =
					await db.query.databaseBackupSnapshot.findMany({
						where: { databaseId: database.id },
						columns: { generation: true, walIndex: true },
					});

				// Use minTxId:maxTxId as unique identifier (stored as generation:walIndex)
				const existingSet = new Set(
					existingSnapshots.map((s) => `${s.generation}:${String(s.walIndex)}`),
				);

				const newSnapshots = ltxFiles.filter(
					(s: LtxFile) =>
						!existingSet.has(`${String(s.minTxId)}:${String(s.maxTxId)}`),
				);

				if (newSnapshots.length > 0) {
					await db.insert(tables.databaseBackupSnapshot).values(
						newSnapshots.map((s: LtxFile) => ({
							databaseId: database.id,
							// Store minTxId as generation and maxTxId as walIndex
							// This repurposes the v0.3.x schema for v0.5.x LTX format
							generation: String(s.minTxId),
							walIndex: s.maxTxId,
							sizeBytes: s.size,
							createdAt: s.created,
						})),
					);

					logger.debug("Collected new LTX snapshots", {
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
