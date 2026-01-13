import {
	isProcessRunning,
	restartBackupProcess,
	updateHeartbeat,
} from "@/services/process-manager.js";

import {
	BackupStatus,
	db,
	OrganizationPlan,
	OrganizationStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

const MAX_RESTART_ATTEMPTS = 3;
const RESTART_COOLDOWN_MS = 60000;

const restartAttempts = new Map<
	string,
	{ count: number; lastAttempt: number }
>();

export async function healthCheckJob(): Promise<void> {
	const activeBackups = await db.query.organizationBackup.findMany({
		where: {
			status: BackupStatus.ACTIVE,
		},
		with: {
			organization: {
				with: {
					databases: {
						columns: { id: true },
					},
				},
			},
		},
	});

	for (const backup of activeBackups) {
		const org = backup.organization;

		if (
			!org ||
			org.plan !== OrganizationPlan.PRO ||
			org.status === OrganizationStatus.DELETED
		) {
			continue;
		}

		if ((org.databases?.length || 0) === 0) {
			continue;
		}

		if (isProcessRunning(backup.organizationId)) {
			await updateHeartbeat(backup.organizationId);
		} else {
			const attempts = restartAttempts.get(backup.organizationId);
			const now = Date.now();

			if (attempts) {
				const timeSinceLastAttempt = now - attempts.lastAttempt;

				if (timeSinceLastAttempt < RESTART_COOLDOWN_MS) {
					logger.debug("Skipping restart due to cooldown", {
						organizationId: backup.organizationId,
						cooldownRemaining: RESTART_COOLDOWN_MS - timeSinceLastAttempt,
					});
					continue;
				}

				if (
					attempts.count >= MAX_RESTART_ATTEMPTS &&
					timeSinceLastAttempt < RESTART_COOLDOWN_MS * 10
				) {
					logger.warn("Max restart attempts reached", {
						organizationId: backup.organizationId,
						attempts: attempts.count,
					});
					continue;
				}

				if (timeSinceLastAttempt >= RESTART_COOLDOWN_MS * 10) {
					restartAttempts.delete(backup.organizationId);
				}
			}

			logger.warn("Backup process not running, attempting restart", {
				organizationId: backup.organizationId,
			});

			try {
				await restartBackupProcess(backup.organizationId);

				const currentAttempts = restartAttempts.get(backup.organizationId);
				restartAttempts.set(backup.organizationId, {
					count: (currentAttempts?.count || 0) + 1,
					lastAttempt: now,
				});
			} catch (error) {
				logger.error("Failed to restart backup process", {
					organizationId: backup.organizationId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	const errorBackups = await db.query.organizationBackup.findMany({
		where: {
			status: BackupStatus.ERROR,
		},
		with: {
			organization: {
				with: {
					databases: {
						columns: { id: true },
					},
				},
			},
		},
	});

	for (const backup of errorBackups) {
		const org = backup.organization;

		if (
			!org ||
			org.plan !== OrganizationPlan.PRO ||
			org.status === OrganizationStatus.DELETED ||
			(org.databases?.length || 0) === 0
		) {
			continue;
		}

		const lastErrorTime = backup.lastErrorAt?.getTime() || 0;
		const timeSinceError = Date.now() - lastErrorTime;

		if (timeSinceError > RESTART_COOLDOWN_MS * 5) {
			logger.info("Attempting to recover errored backup", {
				organizationId: backup.organizationId,
			});

			try {
				await restartBackupProcess(backup.organizationId);
			} catch (error) {
				logger.error("Failed to recover errored backup", {
					organizationId: backup.organizationId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
}
