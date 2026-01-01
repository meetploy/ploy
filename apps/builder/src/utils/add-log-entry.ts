import { publishLogEntry } from "@ploy/cache";

import type { DeploymentLogLevel } from "@ploy/db";

export async function addLogEntry(
	deploymentId: string,
	level: DeploymentLogLevel,
	message: string,
	command?: string,
): Promise<void> {
	await publishLogEntry({
		deploymentId,
		level,
		message,
		command,
		createdAt: new Date().toISOString(),
	});
}
