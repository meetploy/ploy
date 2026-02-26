import { publishLogEntry } from "@meetploy/cache";
import { shortid } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { BuildLogLevel } from "@meetploy/db";

/**
 * Publishes a build log entry to the Redis stream.
 *
 * Returns a Promise so callers can optionally `await` it to guarantee
 * ordering at phase boundaries (e.g. before/after a subprocess).
 * Callers that do NOT await (like the exec-stream data handlers)
 * keep the existing fire-and-forget behaviour.
 */
export async function addLogEntry(
	deploymentId: string,
	level: BuildLogLevel,
	message: string,
	command?: string,
): Promise<void> {
	try {
		await publishLogEntry({
			id: shortid(),
			deploymentId,
			level,
			message: { message },
			command,
			createdAt: new Date().toISOString(),
		});
	} catch (error: unknown) {
		logger.error(
			"Failed to publish log entry to queue",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
