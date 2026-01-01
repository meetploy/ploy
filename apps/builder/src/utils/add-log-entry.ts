import { publishLogEntry } from "@ploy/cache";
import { shortid } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { DeploymentLogLevel } from "@ploy/db";

export function addLogEntry(
	deploymentId: string,
	level: DeploymentLogLevel,
	message: string,
	command?: string,
): void {
	void publishLogEntry({
		id: shortid(),
		deploymentId,
		level,
		message,
		command,
		createdAt: new Date().toISOString(),
	}).catch((error) => {
		logger.error(
			"Failed to publish log entry to queue",
			error instanceof Error ? error : new Error(String(error)),
		);
	});
}
