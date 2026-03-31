import { listLtxFiles } from "@/services/restore.js";

import { db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export async function collectSnapshotsJob(): Promise<void> {
	const databases = await db.query.database.findMany({
		columns: { id: true, organizationId: true },
	});

	for (const database of databases) {
		try {
			const ltxFiles: Array<{
				minTxId: number;
				maxTxId: number;
				size: number;
				created: Date;
			}> = listLtxFiles(database.id);

			if (ltxFiles.length === 0) {
				continue;
			}

			const existingSnapshots = await db.query.databaseBackupSnapshot.findMany({
				where: { databaseId: database.id },
				columns: { generation: true, walIndex: true },
			});

			const existingSet = new Set(
				existingSnapshots.map((snapshot) => {
					return `${snapshot.generation}:${String(snapshot.walIndex)}`;
				}),
			);

			const newSnapshots = ltxFiles.filter((snapshot) => {
				return !existingSet.has(
					`${String(snapshot.minTxId)}:${String(snapshot.maxTxId)}`,
				);
			});

			if (newSnapshots.length > 0) {
				await db.insert(tables.databaseBackupSnapshot).values(
					newSnapshots.map((snapshot) => ({
						databaseId: database.id,
						generation: String(snapshot.minTxId),
						walIndex: snapshot.maxTxId,
						sizeBytes: snapshot.size,
						createdAt: snapshot.created,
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
				organizationId: database.organizationId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
