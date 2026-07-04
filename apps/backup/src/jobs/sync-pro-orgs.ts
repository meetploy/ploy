import {
	getRunningProcessIds,
	isProcessRunning,
	restartBackupProcess,
	startBackupProcess,
	stopBackupProcess,
} from "@/services/process-manager.js";

import {
	BackupStatus,
	db,
	OrganizationPlan,
	OrganizationStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isPaidPlan } from "@meetploy/shared";

const databaseCountCache = new Map<string, number>();

export async function syncProOrgsJob(): Promise<void> {
	const proOrgs = await db.query.organization.findMany({
		where: {
			plan: { in: [OrganizationPlan.PRO, OrganizationPlan.ENTERPRISE] },
			status: { ne: OrganizationStatus.DELETED },
		},
		with: {
			databases: {
				columns: { id: true },
			},
			backup: true,
		},
	});

	for (const org of proOrgs) {
		const databaseCount = org.databases.length;

		if (databaseCount === 0) {
			if (isProcessRunning(org.id)) {
				logger.info("Stopping backup for org with no databases", {
					organizationId: org.id,
				});

				await stopBackupProcess(org.id);
			}
			continue;
		}

		const hasRunningProcess = isProcessRunning(org.id);
		const previousCount = databaseCountCache.get(org.id);

		if (!hasRunningProcess) {
			logger.info("Starting backup for Pro organization", {
				organizationId: org.id,
				databaseCount,
			});

			await startBackupProcess(org.id);
			databaseCountCache.set(org.id, databaseCount);
		} else if (previousCount !== undefined && previousCount !== databaseCount) {
			logger.info("Database count changed, restarting backup", {
				organizationId: org.id,
				previousCount,
				newCount: databaseCount,
			});

			await restartBackupProcess(org.id);
			databaseCountCache.set(org.id, databaseCount);
		} else {
			databaseCountCache.set(org.id, databaseCount);
		}
	}

	const proOrgIds = new Set(proOrgs.map((o) => o.id));

	const runningOrgIds = getRunningProcessIds();

	for (const orgId of runningOrgIds) {
		if (!proOrgIds.has(orgId)) {
			logger.info("Stopping backup for non-Pro organization", {
				organizationId: orgId,
			});

			await stopBackupProcess(orgId);
			databaseCountCache.delete(orgId);
		}
	}

	const activeBackups = await db.query.organizationBackup.findMany({
		where: {
			status: BackupStatus.ACTIVE,
		},
		with: {
			organization: true,
		},
	});

	for (const backup of activeBackups) {
		const org = backup.organization;

		if (
			!org ||
			!isPaidPlan(org.plan) ||
			org.status === OrganizationStatus.DELETED
		) {
			if (!isProcessRunning(backup.organizationId)) {
				logger.info("Marking backup as inactive for non-Pro org", {
					organizationId: backup.organizationId,
				});

				await stopBackupProcess(backup.organizationId);
			}
		}
	}
}
