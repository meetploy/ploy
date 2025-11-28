import { db, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { DeploymentLogLevel } from "@ploy/db";

export async function addLogEntry(
	deploymentId: string,
	level: DeploymentLogLevel,
	message: string,
	command?: string,
): Promise<void> {
	try {
		await db.insert(tables.deploymentLog).values({
			deploymentId,
			level,
			message,
			command,
		});
	} catch (error) {
		logger.error(
			"Failed to add log entry",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
