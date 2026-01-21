import { publishLogEntry } from "@meetploy/cache";
import { shortid } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { DeploymentLogLevel } from "@meetploy/db";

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
		message: { message },
		command,
		createdAt: new Date().toISOString(),
	}).catch((error) => {
		logger.error(
			"Failed to publish log entry to queue",
			error instanceof Error ? error : new Error(String(error)),
		);
	});
}
