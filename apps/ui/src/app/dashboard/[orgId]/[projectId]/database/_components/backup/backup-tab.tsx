"use client";

import { BackupStatus } from "./backup-status";
import { SnapshotList } from "./snapshot-list";

interface BackupTabProps {
	orgId: string;
	databaseId: string;
	databaseName: string;
}

export function BackupTab({ orgId, databaseId, databaseName }: BackupTabProps) {
	return (
		<div className="space-y-6">
			<BackupStatus orgId={orgId} />

			<div className="space-y-4">
				<h3 className="text-lg font-semibold">Backup Snapshots</h3>
				<SnapshotList
					orgId={orgId}
					databaseId={databaseId}
					databaseName={databaseName}
				/>
			</div>
		</div>
	);
}
