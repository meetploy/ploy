import { publishLogEntry } from "@ploy/cache";
import { shortid } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { DeploymentLogLevel } from "@ploy/db";

// Sequence counter to ensure ordering within the same millisecond
// Uses high-resolution time (microseconds) combined with a counter
let lastTimestamp = 0;
let sequenceCounter = 0;

function generateSequence(): number {
	// Use microsecond precision timestamp
	const now = Math.floor(performance.now() * 1000);
	const timestamp = Date.now() * 1000 + (now % 1000);

	if (timestamp === lastTimestamp) {
		sequenceCounter++;
	} else {
		lastTimestamp = timestamp;
		sequenceCounter = 0;
	}

	// Combine timestamp with counter: timestamp * 1000 + counter
	// This gives us room for 1000 logs per microsecond
	return timestamp * 1000 + sequenceCounter;
}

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
		sequence: generateSequence(),
	}).catch((error) => {
		logger.error(
			"Failed to publish log entry to queue",
			error instanceof Error ? error : new Error(String(error)),
		);
	});
}
