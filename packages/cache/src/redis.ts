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

export const DEPLOYMENT_LOG_QUEUE = "deployment_log_queue";

export interface QueuedLogEntry {
	id: string;
	deploymentId: string;
	level: string;
	message: string;
	command?: string;
	createdAt: string;
}

export async function publishLogEntry(entry: QueuedLogEntry): Promise<void> {
	try {
		await redisClient.rpush(DEPLOYMENT_LOG_QUEUE, JSON.stringify(entry));
	} catch (error) {
		logger.error(
			"Error publishing log entry to queue",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function consumeLogEntries(
	batchSize = 100,
): Promise<QueuedLogEntry[]> {
	try {
		const entries: QueuedLogEntry[] = [];
		const results = await redisClient.lpop(DEPLOYMENT_LOG_QUEUE, batchSize);

		if (!results) {
			return entries;
		}

		for (const result of results) {
			try {
				entries.push(JSON.parse(result) as QueuedLogEntry);
			} catch {
				logger.error("Failed to parse log entry from queue", {
					entry: result,
				});
			}
		}

		return entries;
	} catch (error) {
		logger.error(
			"Error consuming log entries from queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

export async function getLogQueueLength(): Promise<number> {
	try {
		return await redisClient.llen(DEPLOYMENT_LOG_QUEUE);
	} catch (error) {
		logger.error(
			"Error getting log queue length",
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
