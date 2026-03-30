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

const databaseSignatureCache = new Map<string, string>();

export async function syncProOrgsJob(): Promise<void> {
	const proOrgs = await db.query.organization.findMany({
		where: {
			plan: OrganizationPlan.PRO,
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
		const databaseSignature = org.databases
			.map((database) => database.id)
			.sort()
			.join(",");

		if (databaseCount === 0) {
			if (isProcessRunning(org.id)) {
				logger.info("Stopping backup for org with no databases", {
					organizationId: org.id,
				});

				await stopBackupProcess(org.id);
			}
			databaseSignatureCache.delete(org.id);
			continue;
		}

		const hasRunningProcess = isProcessRunning(org.id);
		const previousSignature = databaseSignatureCache.get(org.id);

		if (!hasRunningProcess) {
			logger.info("Starting backup for Pro organization", {
				organizationId: org.id,
				databaseCount,
			});

			await startBackupProcess(org.id);
			databaseSignatureCache.set(org.id, databaseSignature);
		} else if (
			previousSignature !== undefined &&
			previousSignature !== databaseSignature
		) {
			logger.info("Database set changed, restarting backup", {
				organizationId: org.id,
				previousSignature,
				databaseSignature,
			});

			await restartBackupProcess(org.id);
			databaseSignatureCache.set(org.id, databaseSignature);
		} else {
			databaseSignatureCache.set(org.id, databaseSignature);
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
			databaseSignatureCache.delete(orgId);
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
			org.plan !== OrganizationPlan.PRO ||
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
