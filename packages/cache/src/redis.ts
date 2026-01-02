import { Redis } from "ioredis";

import { logger } from "@ploy/logger";

export const redisClient = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
});

redisClient.on("error", (err) =>
	logger.error(
		"Redis Client Error",
		err instanceof Error ? err : new Error(String(err)),
	),
);

export const DEPLOYMENT_LOG_STREAM = "deployment_log_stream";
export const DEPLOYMENT_LOG_CONSUMER_GROUP = "log_processors";
export const DEPLOYMENT_LOG_CONSUMER_NAME =
	process.env.HOSTNAME || `consumer_${process.pid}`;

export interface QueuedLogEntry {
	id: string;
	deploymentId: string;
	level: string;
	message: string;
	command?: string;
	createdAt: string;
}

export interface StreamLogEntry extends QueuedLogEntry {
	streamId: string;
}

/**
 * Initialize the consumer group for the log stream.
 * Creates the group if it doesn't exist.
 */
export async function initLogStreamConsumerGroup(): Promise<void> {
	try {
		await redisClient.xgroup(
			"CREATE",
			DEPLOYMENT_LOG_STREAM,
			DEPLOYMENT_LOG_CONSUMER_GROUP,
			"0",
			"MKSTREAM",
		);
		logger.info("Created log stream consumer group", {
			stream: DEPLOYMENT_LOG_STREAM,
			group: DEPLOYMENT_LOG_CONSUMER_GROUP,
		});
	} catch (error) {
		// BUSYGROUP error means group already exists, which is fine
		if (error instanceof Error && error.message.includes("BUSYGROUP")) {
			logger.debug("Log stream consumer group already exists");
		} else {
			logger.error(
				"Error creating log stream consumer group",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw error;
		}
	}
}

/**
 * Publish a log entry to the Redis Stream using XADD.
 */
export async function publishLogEntry(entry: QueuedLogEntry): Promise<void> {
	try {
		await redisClient.xadd(
			DEPLOYMENT_LOG_STREAM,
			"*",
			"data",
			JSON.stringify(entry),
		);
	} catch (error) {
		logger.error(
			"Error publishing log entry to stream",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * Consume log entries from the Redis Stream using XREADGROUP.
 * Messages are not removed until explicitly acknowledged.
 */
export async function consumeLogEntries(
	batchSize = 100,
): Promise<StreamLogEntry[]> {
	try {
		const entries: StreamLogEntry[] = [];

		// Read new messages from the stream
		const results = await redisClient.xreadgroup(
			"GROUP",
			DEPLOYMENT_LOG_CONSUMER_GROUP,
			DEPLOYMENT_LOG_CONSUMER_NAME,
			"COUNT",
			batchSize,
			"BLOCK",
			100, // Block for 100ms max
			"STREAMS",
			DEPLOYMENT_LOG_STREAM,
			">", // Only read new messages not delivered to other consumers
		);

		if (!results || results.length === 0) {
			return entries;
		}

		// Results format: [[streamName, [[messageId, [field, value, ...]]]]]
		for (const streamResult of results) {
			const [, messages] = streamResult as [string, [string, string[]][]];
			for (const message of messages) {
				const [messageId, fields] = message;
				try {
					// Fields is an array like ['data', '{json}']
					const dataIndex = fields.indexOf("data");
					if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
						const data = JSON.parse(fields[dataIndex + 1]) as QueuedLogEntry;
						entries.push({
							...data,
							streamId: messageId,
						});
					}
				} catch {
					logger.error("Failed to parse log entry from stream", {
						messageId,
					});
				}
			}
		}

		return entries;
	} catch (error) {
		logger.error(
			"Error consuming log entries from stream",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

/**
 * Acknowledge successfully processed messages.
 * Only call this after the messages have been successfully inserted into the database.
 */
export async function acknowledgeLogEntries(
	streamIds: string[],
): Promise<void> {
	if (streamIds.length === 0) {
		return;
	}

	try {
		await redisClient.xack(
			DEPLOYMENT_LOG_STREAM,
			DEPLOYMENT_LOG_CONSUMER_GROUP,
			...streamIds,
		);
		logger.debug("Acknowledged log entries", { count: streamIds.length });
	} catch (error) {
		logger.error(
			"Error acknowledging log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

/**
 * Claim and return pending messages that have been idle for too long.
 * This recovers messages from crashed/failed consumers.
 */
export async function claimPendingLogEntries(
	minIdleTimeMs = 60000, // 1 minute default
	batchSize = 100,
): Promise<StreamLogEntry[]> {
	try {
		const entries: StreamLogEntry[] = [];

		// Get pending messages info
		const pendingInfo = await redisClient.xpending(
			DEPLOYMENT_LOG_STREAM,
			DEPLOYMENT_LOG_CONSUMER_GROUP,
			"-",
			"+",
			batchSize,
		);

		if (!pendingInfo || pendingInfo.length === 0) {
			return entries;
		}

		// Filter messages that have been idle long enough
		const messagesToClaim: string[] = [];
		for (const info of pendingInfo) {
			// info format: [messageId, consumerName, idleTime, deliveryCount]
			const [messageId, , idleTime] = info as [string, string, number, number];
			if (idleTime >= minIdleTimeMs) {
				messagesToClaim.push(messageId);
			}
		}

		if (messagesToClaim.length === 0) {
			return entries;
		}

		// Claim the messages
		const claimedMessages = await redisClient.xclaim(
			DEPLOYMENT_LOG_STREAM,
			DEPLOYMENT_LOG_CONSUMER_GROUP,
			DEPLOYMENT_LOG_CONSUMER_NAME,
			minIdleTimeMs,
			...messagesToClaim,
		);

		if (!claimedMessages || claimedMessages.length === 0) {
			return entries;
		}

		// Parse claimed messages
		for (const message of claimedMessages) {
			const [messageId, fields] = message as [string, string[]];
			if (!fields) {
				continue;
			}

			try {
				const dataIndex = fields.indexOf("data");
				if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
					const data = JSON.parse(fields[dataIndex + 1]) as QueuedLogEntry;
					entries.push({
						...data,
						streamId: messageId,
					});
				}
			} catch {
				logger.error("Failed to parse claimed log entry from stream", {
					messageId,
				});
			}
		}

		if (entries.length > 0) {
			logger.info("Claimed pending log entries from failed consumers", {
				count: entries.length,
			});
		}

		return entries;
	} catch (error) {
		logger.error(
			"Error claiming pending log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

/**
 * Get the length of the stream (total messages including pending).
 */
export async function getLogQueueLength(): Promise<number> {
	try {
		return await redisClient.xlen(DEPLOYMENT_LOG_STREAM);
	} catch (error) {
		logger.error(
			"Error getting log stream length",
			error instanceof Error ? error : new Error(String(error)),
		);
		return 0;
	}
}

/**
 * Get count of pending messages (not yet acknowledged).
 */
export async function getPendingLogCount(): Promise<number> {
	try {
		const info = await redisClient.xpending(
			DEPLOYMENT_LOG_STREAM,
			DEPLOYMENT_LOG_CONSUMER_GROUP,
		);
		// info format: [pendingCount, firstId, lastId, [[consumer, count], ...]]
		if (info && Array.isArray(info) && info.length > 0) {
			return info[0] as number;
		}
		return 0;
	} catch (error) {
		// Group might not exist yet
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			return 0;
		}
		logger.error(
			"Error getting pending log count",
			error instanceof Error ? error : new Error(String(error)),
		);
		return 0;
	}
}

export async function publishToQueue(
	queue: string,
	message: unknown,
): Promise<void> {
	try {
		await redisClient.lpush(queue, JSON.stringify(message));
	} catch (error) {
		logger.error(
			"Error publishing to queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

export async function consumeFromQueue(
	queue: string,
): Promise<string[] | null> {
	try {
		const result = await redisClient.lpop(queue, 10);

		if (!result) {
			return null;
		}

		return result;
	} catch (error) {
		logger.error(
			"Error consuming from queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

export async function closeRedisClient(): Promise<void> {
	try {
		await redisClient.disconnect();
		logger.info("Redis client disconnected");
	} catch (error) {
		logger.error(
			"Error disconnecting Redis client",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
