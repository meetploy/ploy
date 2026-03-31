import {
	isProcessRunning,
	restartBackupProcess,
	updateHeartbeat,
} from "@/services/process-manager.js";

import { db } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const MAX_RESTART_ATTEMPTS = 3;
const RESTART_COOLDOWN_MS = 60000;

let restartAttempts = { count: 0, lastAttempt: 0 };

export async function healthCheckJob(): Promise<void> {
	const databases = await db.query.database.findMany({
		columns: { id: true },
	});

	if (databases.length === 0) {
		return;
	}

	if (isProcessRunning()) {
		restartAttempts = { count: 0, lastAttempt: 0 };
		await updateHeartbeat();
		return;
	}

	const now = Date.now();
	const timeSinceLastAttempt = now - restartAttempts.lastAttempt;

	if (timeSinceLastAttempt < RESTART_COOLDOWN_MS) {
		logger.debug("Skipping backup restart due to cooldown", {
			cooldownRemaining: RESTART_COOLDOWN_MS - timeSinceLastAttempt,
		});
		return;
	}

	if (
		restartAttempts.count >= MAX_RESTART_ATTEMPTS &&
		timeSinceLastAttempt < RESTART_COOLDOWN_MS * 10
	) {
		logger.warn("Max global backup restart attempts reached", {
			attempts: restartAttempts.count,
		});
		return;
	}

	if (timeSinceLastAttempt >= RESTART_COOLDOWN_MS * 10) {
		restartAttempts = { count: 0, lastAttempt: 0 };
	}

	logger.warn("Global backup process not running, attempting restart");

	try {
		await restartBackupProcess();
		restartAttempts = {
			count: restartAttempts.count + 1,
			lastAttempt: now,
		};
	} catch (error) {
		logger.error("Failed to restart global backup process", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
