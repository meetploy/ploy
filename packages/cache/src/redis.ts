import { Redis } from "ioredis";

import { logger } from "@meetploy/logger";
import {
	fullHour,
	resolveMaxLogLineChars,
	truncateUnifiedLogMessage,
} from "@meetploy/shared";

import type { UnifiedLogMessage, WorkerJobKind } from "@meetploy/shared";

export const redisClient = new Redis({
	host: process.env.EDGE_REDIS_HOST ?? process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.EDGE_REDIS_PORT ?? process.env.REDIS_PORT) || 6380,
	password: process.env.EDGE_REDIS_PASSWORD ?? process.env.REDIS_PASSWORD,
});

redisClient.on("error", (err) => {
	logger.error(
		"Redis Client Error",
		err instanceof Error ? err : new Error(String(err)),
	);
});

/**
 * Client for durable Redis streams and queues (logs, usage, jobs).
 * Kept separate from the cache client so the streams can live on a dedicated
 * instance: set REDIS_STREAMS_* to split, otherwise it falls back to the same
 * connection settings as the cache client.
 */
export const streamsRedisClient = new Redis({
	host:
		process.env.REDIS_STREAMS_HOST ??
		process.env.EDGE_REDIS_HOST ??
		process.env.REDIS_HOST ??
		"localhost",
	port:
		Number(
			process.env.REDIS_STREAMS_PORT ??
				process.env.EDGE_REDIS_PORT ??
				process.env.REDIS_PORT,
		) || 6380,
	password:
		process.env.REDIS_STREAMS_PASSWORD ??
		process.env.EDGE_REDIS_PASSWORD ??
		process.env.REDIS_PASSWORD,
});

streamsRedisClient.on("error", (err) => {
	logger.error(
		"Redis Streams Client Error",
		err instanceof Error ? err : new Error(String(err)),
	);
});

/**
 * Counts requests for billing. By default the client sends a command again if
 * the connection broke before the answer came. Redis may have counted it by
 * then, so the customer would pay twice. This one sends every command at most
 * once; an unanswered one may be lost, in the customer's favour.
 */
export const requestCounterRedisClient = new Redis({
	...streamsRedisClient.options,
	autoResendUnfulfilledCommands: false,
	// Only the internal API counts requests.
	lazyConnect: true,
	// The client never settles a command it does not send again.
	commandTimeout: 5000,
});
requestCounterRedisClient.on("error", (error) => {
	logger.error("Request counter Redis connection failed", error);
});

export const aiUsageRedisClient = new Redis({
	...streamsRedisClient.options,
	enableOfflineQueue: false,
	maxRetriesPerRequest: 1,
	commandTimeout: 2000,
});
aiUsageRedisClient.on("error", () => {
	logger.error("AI usage Redis connection failed");
});

export const BUILD_LOG_STREAM = "build_log_stream";
export const BUILD_LOG_CONSUMER_GROUP = "log_processors";
export const BUILD_LOG_CONSUMER_NAME =
	process.env.HOSTNAME ?? `consumer_${String(process.pid)}`;
export const BUILD_LOG_DEAD_LETTER_STREAM = "build_log_dead_letter";

// Live log stream constants
export const LIVE_LOG_STREAM = "live_log_stream";
export const LIVE_LOG_CONSUMER_GROUP = "live_log_processors";
export const LIVE_LOG_CONSUMER_NAME =
	process.env.HOSTNAME ?? `live_consumer_${String(process.pid)}`;
export const LIVE_LOG_DEAD_LETTER_STREAM = "live_log_dead_letter";
// Lines of projects whose request logs are off. The id of an entry is usually
// the exact time; here it is a number, for which they need their own streams.
export const ANONYMOUS_LIVE_LOG_STREAM = "live_log_anonymous_stream";
export const ANONYMOUS_LIVE_LOG_DEAD_LETTER_STREAM =
	"live_log_anonymous_dead_letter";
const LIVE_LOG_STREAMS = [LIVE_LOG_STREAM, ANONYMOUS_LIVE_LOG_STREAM] as const;

// Request log stream constants
export const REQUEST_LOG_STREAM = "request_log_stream";
export const REQUEST_LOG_CONSUMER_GROUP = "request_log_processors";
export const REQUEST_LOG_CONSUMER_NAME =
	process.env.HOSTNAME ?? `request_consumer_${String(process.pid)}`;
export const REQUEST_LOG_DEAD_LETTER_STREAM = "request_log_dead_letter";

export const MAX_LOG_RETRY_COUNT = 20;
export const BASE_RETRY_DELAY_MS = 1000; // 1 second base delay for exponential backoff

function parsePositiveIntegerEnv(
	value: string | undefined,
	fallback: number,
	name: string,
): number {
	if (value === undefined || value.trim() === "") {
		return fallback;
	}

	const parsedValue = Number.parseInt(value, 10);
	if (Number.isFinite(parsedValue) && parsedValue > 0) {
		return parsedValue;
	}

	logger.warn("Invalid Redis stream length configuration, using fallback", {
		envVar: name,
		value,
		fallback,
	});
	return fallback;
}

const DEFAULT_DEAD_LETTER_STREAM_MAX_LENGTH = parsePositiveIntegerEnv(
	process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH,
	1000,
	"REDIS_DEAD_LETTER_STREAM_MAX_LENGTH",
);

// Hard cap on active log streams so a stalled consumer can never grow a
// stream until Redis hits maxmemory and starts evicting unrelated keys.
// Oldest unprocessed entries are dropped once the cap is reached.
const DEFAULT_ACTIVE_STREAM_MAX_LENGTH = parsePositiveIntegerEnv(
	process.env.REDIS_STREAM_MAX_LENGTH,
	10000,
	"REDIS_STREAM_MAX_LENGTH",
);

/** Gives entries running numbers instead of times. Needs Redis 7. */
export const NUMBERED = "0-*";

async function appendToStream(
	stream: string,
	id: "*" | typeof NUMBERED,
	...fields: string[]
): Promise<void> {
	await streamsRedisClient.xadd(
		stream,
		"MAXLEN",
		"~",
		DEFAULT_ACTIVE_STREAM_MAX_LENGTH,
		id,
		...fields,
	);
}

async function appendToDeadLetterStream(
	stream: string,
	id: "*" | typeof NUMBERED,
	...fields: string[]
): Promise<void> {
	await streamsRedisClient.xadd(
		stream,
		"MAXLEN",
		"~",
		DEFAULT_DEAD_LETTER_STREAM_MAX_LENGTH,
		id,
		...fields,
	);
}

async function acknowledgeAndDeleteEntries(
	stream: string,
	group: string,
	streamIds: string[],
): Promise<void> {
	const acknowledgedCount = await streamsRedisClient.xack(
		stream,
		group,
		...streamIds,
	);
	if (acknowledgedCount !== streamIds.length) {
		// A shortfall means the entries are no longer in this group's PEL:
		// another consumer claimed and acknowledged them, or the stream key was
		// evicted and recreated. Processing is idempotent (inserts use ON
		// CONFLICT DO NOTHING), so warn and continue — throwing here would skip
		// XDEL and leave already-processed entries in the stream forever.
		logger.warn("Some Redis stream entries were already acknowledged", {
			stream,
			group,
			expectedCount: streamIds.length,
			acknowledgedCount,
			streamIds,
		});
	}
	await streamsRedisClient.xdel(stream, ...streamIds);
}

export interface QueuedLogEntry {
	id: string;
	deploymentId: string;
	level: string;
	message: UnifiedLogMessage;
	command?: string;
	createdAt: string;
}

export interface StreamLogEntry extends QueuedLogEntry {
	streamId: string;
	deliveryCount?: number;
}

// Live log entry types
export interface QueuedLiveLogEntry {
	id: string;
	createdAt: string;
	deploymentId: string;
	requestUrl: string;
	level: string;
	kind?: string;
	message: UnifiedLogMessage;
	metadata?: Record<string, unknown> | null;
	timestamp: string;
	traceId?: string;
	price?: string | null;
	/** Request logs of the project are off, so it must not lead to a request. */
	anonymous?: boolean;
}

export interface StreamLiveLogEntry extends QueuedLiveLogEntry {
	stream: (typeof LIVE_LOG_STREAMS)[number];
	streamId: string;
	deliveryCount?: number;
}

// Request log entry types
export interface QueuedRequestLogEntry {
	id: string;
	createdAt: string;
	deploymentId: string;
	method: string;
	path: string;
	url: string;
	headers: Record<string, string>;
	statusCode?: number;
	clientIp?: string;
	wallTime?: number;
	cpuTime?: number;
	outcome?: string;
	timestamp: string;
	// Analytics fields
	responseContentType?: string;
	origin?: string;
	requestSize?: number;
	responseSize?: number;
	visitorHash?: string;
	traceId?: string;
	requestId?: string;
	handlerPod?: string;
	// Deployment whose service binding invoked this request.
	callerDeploymentId?: string;
	// Background job that invoked this request.
	trigger?: WorkerJobKind;
}

export interface StreamRequestLogEntry extends QueuedRequestLogEntry {
	streamId: string;
	deliveryCount?: number;
}

/**
 * Initialize the consumer group for the log stream.
 * Creates the group if it doesn't exist.
 */
export async function initLogStreamConsumerGroup(): Promise<void> {
	try {
		await streamsRedisClient.xgroup(
			"CREATE",
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			"0",
			"MKSTREAM",
		);
		logger.info("Created log stream consumer group", {
			stream: BUILD_LOG_STREAM,
			group: BUILD_LOG_CONSUMER_GROUP,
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
		await appendToStream(
			BUILD_LOG_STREAM,
			"*",
			"data",
			JSON.stringify({
				...entry,
				message: truncateUnifiedLogMessage(entry.message),
			}),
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
		const results = await streamsRedisClient.xreadgroup(
			"GROUP",
			BUILD_LOG_CONSUMER_GROUP,
			BUILD_LOG_CONSUMER_NAME,
			"COUNT",
			batchSize,
			"BLOCK",
			100, // Block for 100ms max
			"STREAMS",
			BUILD_LOG_STREAM,
			">", // Only read new messages not delivered to other consumers
		);

		if (!results || results.length === 0) {
			return entries;
		}

		// Results format: [[streamName, [[messageId, [field, value, ...]]]]]
		for (const streamResult of results) {
			const [, messages] = streamResult as [string, [string, string[]][]];
			if (!messages) {
				continue;
			}
			for (const message of messages) {
				const [messageId, fields] = message;
				if (!fields) {
					continue;
				}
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
		// Handle NOGROUP error by auto-creating the consumer group
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			logger.info("Consumer group does not exist, creating it automatically", {
				stream: BUILD_LOG_STREAM,
				group: BUILD_LOG_CONSUMER_GROUP,
			});
			try {
				await initLogStreamConsumerGroup();
			} catch (initError) {
				logger.error(
					"Failed to auto-create consumer group",
					initError instanceof Error ? initError : new Error(String(initError)),
				);
			}
			return [];
		}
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
		await acknowledgeAndDeleteEntries(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			streamIds,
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

interface PendingMessageInfo {
	messageId: string;
	consumerName: string;
	idleTime: number;
	deliveryCount: number;
}

/**
 * Claim and return pending messages that have been idle for long enough
 * based on exponential backoff. Messages that exceed MAX_LOG_RETRY_COUNT
 * are moved to the dead letter queue.
 */
export async function claimPendingLogEntries(
	baseMinIdleTimeMs = 60000,
	batchSize = 100,
): Promise<StreamLogEntry[]> {
	try {
		const entries: StreamLogEntry[] = [];

		// Get pending messages info
		const pendingInfo = await streamsRedisClient.xpending(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			"-",
			"+",
			batchSize,
		);

		if (!pendingInfo || pendingInfo.length === 0) {
			return entries;
		}

		// Parse pending info and check retry limits
		const pendingMessages: PendingMessageInfo[] = [];
		const exceededRetryMessages: PendingMessageInfo[] = [];

		for (const info of pendingInfo) {
			// info format: [messageId, consumerName, idleTime, deliveryCount]
			const [messageId, consumerName, idleTime, deliveryCount] = info as [
				string,
				string,
				number,
				number,
			];

			const msgInfo: PendingMessageInfo = {
				messageId,
				consumerName,
				idleTime,
				deliveryCount,
			};

			if (deliveryCount > MAX_LOG_RETRY_COUNT) {
				exceededRetryMessages.push(msgInfo);
			} else {
				// Use exponential backoff: only claim if idle time exceeds backoff delay
				// Never claim below the caller's idle floor: a low delivery count
				// yields a backoff shorter than a slow insert, letting one replica
				// steal a batch another replica is still processing.
				const requiredIdleTime = Math.max(
					baseMinIdleTimeMs,
					calculateBackoffDelay(deliveryCount),
				);
				if (idleTime >= requiredIdleTime) {
					pendingMessages.push(msgInfo);
				}
			}
		}

		// Handle messages that exceeded retry limit - move to dead letter queue
		if (exceededRetryMessages.length > 0) {
			for (const msgInfo of exceededRetryMessages) {
				try {
					// Claim the message first to get its data
					const claimedMessages = await streamsRedisClient.xclaim(
						BUILD_LOG_STREAM,
						BUILD_LOG_CONSUMER_GROUP,
						BUILD_LOG_CONSUMER_NAME,
						0, // Claim immediately regardless of idle time
						msgInfo.messageId,
					);

					if (claimedMessages && claimedMessages.length > 0) {
						const [messageId, fields] = claimedMessages[0] as [
							string,
							string[],
						];
						if (fields) {
							const dataIndex = fields.indexOf("data");
							if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
								const data = JSON.parse(
									fields[dataIndex + 1],
								) as QueuedLogEntry;
								const entry: StreamLogEntry = {
									...data,
									streamId: messageId,
									deliveryCount: msgInfo.deliveryCount,
								};
								await moveToDeadLetterQueue(
									entry,
									`Exceeded max retry count of ${String(MAX_LOG_RETRY_COUNT)}`,
								);
							}
						}
					}
				} catch (dlqError) {
					logger.error(
						"Failed to move message to dead letter queue",
						dlqError instanceof Error ? dlqError : new Error(String(dlqError)),
					);
				}
			}
		}

		// Claim messages that are ready for retry (passed backoff delay)
		if (pendingMessages.length === 0) {
			return entries;
		}

		const messagesToClaim = pendingMessages.map((m) => m.messageId);
		const deliveryCountMap = new Map(
			pendingMessages.map((m) => [m.messageId, m.deliveryCount]),
		);

		// Claim the messages
		const claimedMessages = await streamsRedisClient.xclaim(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			BUILD_LOG_CONSUMER_NAME,
			0, // We already checked idle time with backoff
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
						deliveryCount: deliveryCountMap.get(messageId),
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
				deliveryCounts: entries.map((e) => e.deliveryCount),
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
		return await streamsRedisClient.xlen(BUILD_LOG_STREAM);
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
		const info = await streamsRedisClient.xpending(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
		);
		// info format: [pendingCount, firstId, lastId, [[consumer, count], ...]]
		if (Array.isArray(info) && info.length > 0) {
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

/**
 * Move a failed log entry to the dead letter queue after max retries exceeded.
 * Also acknowledges the original message to remove it from the main stream.
 */
export async function moveToDeadLetterQueue(
	entry: StreamLogEntry,
	reason: string,
): Promise<void> {
	try {
		// Add to dead letter stream with metadata
		await appendToDeadLetterStream(
			BUILD_LOG_DEAD_LETTER_STREAM,
			"*",
			"data",
			JSON.stringify(entry),
			"reason",
			reason,
			"originalStreamId",
			entry.streamId,
			"failedAt",
			new Date().toISOString(),
		);

		// Acknowledge the original message to remove it from pending
		await acknowledgeAndDeleteEntries(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			[entry.streamId],
		);

		logger.warn("Moved log entry to dead letter queue", {
			streamId: entry.streamId,
			deploymentId: entry.deploymentId,
			reason,
			deliveryCount: entry.deliveryCount,
		});
	} catch (error) {
		logger.error(
			"Error moving log entry to dead letter queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

/**
 * Calculate exponential backoff delay based on delivery count.
 * Returns delay in milliseconds: base * 2^(deliveryCount - 1), capped at 5 minutes.
 */
export function calculateBackoffDelay(deliveryCount: number): number {
	const delay =
		BASE_RETRY_DELAY_MS * Math.pow(2, Math.max(0, deliveryCount - 1));
	return Math.min(delay, 5 * 60 * 1000); // Cap at 5 minutes
}

// ============================================================================
// LIVE LOG STREAM FUNCTIONS
// ============================================================================

/**
 * Initialize the consumer groups for the live log streams.
 * Creates a group if it doesn't exist.
 */
export async function initLiveLogStreamConsumerGroup(): Promise<void> {
	for (const stream of LIVE_LOG_STREAMS) {
		await createLiveLogConsumerGroup(stream);
	}
}

async function createLiveLogConsumerGroup(stream: string): Promise<void> {
	try {
		await streamsRedisClient.xgroup(
			"CREATE",
			stream,
			LIVE_LOG_CONSUMER_GROUP,
			"0",
			"MKSTREAM",
		);
		logger.info("Created live log stream consumer group", {
			stream,
			group: LIVE_LOG_CONSUMER_GROUP,
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes("BUSYGROUP")) {
			logger.debug("Live log stream consumer group already exists");
		} else {
			logger.error(
				"Error creating live log stream consumer group",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw error;
		}
	}
}

/**
 * Publish a live log entry to the Redis Stream using XADD.
 */
export async function publishLiveLogEntry(
	entry: QueuedLiveLogEntry,
): Promise<void> {
	try {
		await appendToStream(
			entry.anonymous ? ANONYMOUS_LIVE_LOG_STREAM : LIVE_LOG_STREAM,
			entry.anonymous ? NUMBERED : "*",
			"data",
			JSON.stringify({
				...entry,
				message: truncateUnifiedLogMessage(
					entry.message,
					resolveMaxLogLineChars(process.env.LOG_LINE_MAX_CHARS),
				),
			}),
		);
	} catch (error) {
		logger.error(
			"Error publishing live log entry to stream",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * Consume live log entries from the Redis Stream using XREADGROUP.
 * Messages are not removed until explicitly acknowledged.
 */
export async function consumeLiveLogEntries(
	batchSize = 100,
): Promise<StreamLiveLogEntry[]> {
	try {
		const entries: StreamLiveLogEntry[] = [];

		const results = await streamsRedisClient.xreadgroup(
			"GROUP",
			LIVE_LOG_CONSUMER_GROUP,
			LIVE_LOG_CONSUMER_NAME,
			"COUNT",
			batchSize,
			"BLOCK",
			100,
			"STREAMS",
			...LIVE_LOG_STREAMS,
			...LIVE_LOG_STREAMS.map(() => ">"),
		);

		if (!results || results.length === 0) {
			return entries;
		}

		for (const streamResult of results) {
			const [stream, messages] = streamResult as [
				StreamLiveLogEntry["stream"],
				[string, string[]][],
			];
			if (!messages) {
				continue;
			}
			for (const message of messages) {
				const [messageId, fields] = message;
				if (!fields) {
					continue;
				}
				try {
					const dataIndex = fields.indexOf("data");
					if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
						const data = JSON.parse(
							fields[dataIndex + 1],
						) as QueuedLiveLogEntry;
						entries.push({
							...data,
							stream,
							streamId: messageId,
						});
					}
				} catch {
					logger.error("Failed to parse live log entry from stream", {
						messageId,
					});
				}
			}
		}

		return entries;
	} catch (error) {
		// Handle NOGROUP error by auto-creating the consumer group
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			logger.info("Consumer group does not exist, creating it automatically", {
				streams: LIVE_LOG_STREAMS,
				group: LIVE_LOG_CONSUMER_GROUP,
			});
			try {
				await initLiveLogStreamConsumerGroup();
			} catch (initError) {
				logger.error(
					"Failed to auto-create consumer group",
					initError instanceof Error ? initError : new Error(String(initError)),
				);
			}
			return [];
		}
		logger.error(
			"Error consuming live log entries from stream",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

/**
 * Acknowledge successfully processed live log messages.
 */
export async function acknowledgeLiveLogEntries(
	entries: Pick<StreamLiveLogEntry, "stream" | "streamId">[],
): Promise<void> {
	try {
		for (const stream of LIVE_LOG_STREAMS) {
			const streamIds = entries
				.filter((entry) => entry.stream === stream)
				.map((entry) => entry.streamId);
			if (streamIds.length > 0) {
				await acknowledgeAndDeleteEntries(
					stream,
					LIVE_LOG_CONSUMER_GROUP,
					streamIds,
				);
			}
		}
		logger.debug("Acknowledged live log entries", { count: entries.length });
	} catch (error) {
		logger.error(
			"Error acknowledging live log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

interface PendingLiveLogMessageInfo {
	messageId: string;
	consumerName: string;
	idleTime: number;
	deliveryCount: number;
}

/**
 * Claim and return pending live log messages that have been idle for long enough.
 */
export async function claimPendingLiveLogEntries(
	baseMinIdleTimeMs = 60000,
	batchSize = 100,
): Promise<StreamLiveLogEntry[]> {
	const entries: StreamLiveLogEntry[] = [];
	for (const stream of LIVE_LOG_STREAMS) {
		entries.push(
			...(await claimPendingOfStream(stream, baseMinIdleTimeMs, batchSize)),
		);
	}
	return entries;
}

async function claimPendingOfStream(
	stream: StreamLiveLogEntry["stream"],
	baseMinIdleTimeMs: number,
	batchSize: number,
): Promise<StreamLiveLogEntry[]> {
	try {
		const entries: StreamLiveLogEntry[] = [];

		const pendingInfo = await streamsRedisClient.xpending(
			stream,
			LIVE_LOG_CONSUMER_GROUP,
			"-",
			"+",
			batchSize,
		);

		if (!pendingInfo || pendingInfo.length === 0) {
			return entries;
		}

		const pendingMessages: PendingLiveLogMessageInfo[] = [];
		const exceededRetryMessages: PendingLiveLogMessageInfo[] = [];

		for (const info of pendingInfo) {
			const [messageId, consumerName, idleTime, deliveryCount] = info as [
				string,
				string,
				number,
				number,
			];

			const msgInfo: PendingLiveLogMessageInfo = {
				messageId,
				consumerName,
				idleTime,
				deliveryCount,
			};

			if (deliveryCount > MAX_LOG_RETRY_COUNT) {
				exceededRetryMessages.push(msgInfo);
			} else {
				// Never claim below the caller's idle floor: a low delivery count
				// yields a backoff shorter than a slow insert, letting one replica
				// steal a batch another replica is still processing.
				const requiredIdleTime = Math.max(
					baseMinIdleTimeMs,
					calculateBackoffDelay(deliveryCount),
				);
				if (idleTime >= requiredIdleTime) {
					pendingMessages.push(msgInfo);
				}
			}
		}

		// Handle messages that exceeded retry limit
		if (exceededRetryMessages.length > 0) {
			for (const msgInfo of exceededRetryMessages) {
				try {
					const claimedMessages = await streamsRedisClient.xclaim(
						stream,
						LIVE_LOG_CONSUMER_GROUP,
						LIVE_LOG_CONSUMER_NAME,
						0,
						msgInfo.messageId,
					);

					if (claimedMessages && claimedMessages.length > 0) {
						const [messageId, fields] = claimedMessages[0] as [
							string,
							string[],
						];
						if (fields) {
							const dataIndex = fields.indexOf("data");
							if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
								const data = JSON.parse(
									fields[dataIndex + 1],
								) as QueuedLiveLogEntry;
								const entry: StreamLiveLogEntry = {
									...data,
									stream,
									streamId: messageId,
									deliveryCount: msgInfo.deliveryCount,
								};
								await moveLiveLogToDeadLetterQueue(
									entry,
									`Exceeded max retry count of ${String(MAX_LOG_RETRY_COUNT)}`,
								);
							}
						}
					}
				} catch (dlqError) {
					logger.error(
						"Failed to move live log message to dead letter queue",
						dlqError instanceof Error ? dlqError : new Error(String(dlqError)),
					);
				}
			}
		}

		if (pendingMessages.length === 0) {
			return entries;
		}

		const messagesToClaim = pendingMessages.map((m) => m.messageId);
		const deliveryCountMap = new Map(
			pendingMessages.map((m) => [m.messageId, m.deliveryCount]),
		);

		const claimedMessages = await streamsRedisClient.xclaim(
			stream,
			LIVE_LOG_CONSUMER_GROUP,
			LIVE_LOG_CONSUMER_NAME,
			0,
			...messagesToClaim,
		);

		if (!claimedMessages || claimedMessages.length === 0) {
			return entries;
		}

		for (const message of claimedMessages) {
			const [messageId, fields] = message as [string, string[]];
			if (!fields) {
				continue;
			}

			try {
				const dataIndex = fields.indexOf("data");
				if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
					const data = JSON.parse(fields[dataIndex + 1]) as QueuedLiveLogEntry;
					entries.push({
						...data,
						stream,
						streamId: messageId,
						deliveryCount: deliveryCountMap.get(messageId),
					});
				}
			} catch {
				logger.error("Failed to parse claimed live log entry from stream", {
					messageId,
				});
			}
		}

		if (entries.length > 0) {
			logger.info("Claimed pending live log entries from failed consumers", {
				count: entries.length,
				deliveryCounts: entries.map((e) => e.deliveryCount),
			});
		}

		return entries;
	} catch (error) {
		logger.error(
			"Error claiming pending live log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

/**
 * Get count of pending live log messages.
 */
export async function getPendingLiveLogCount(): Promise<number> {
	let count = 0;
	for (const stream of LIVE_LOG_STREAMS) {
		count += await countPendingOfStream(stream);
	}
	return count;
}

async function countPendingOfStream(stream: string): Promise<number> {
	try {
		const info = await streamsRedisClient.xpending(
			stream,
			LIVE_LOG_CONSUMER_GROUP,
		);
		if (Array.isArray(info) && info.length > 0) {
			return info[0] as number;
		}
		return 0;
	} catch (error) {
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			return 0;
		}
		logger.error(
			"Error getting pending live log count",
			error instanceof Error ? error : new Error(String(error)),
		);
		return 0;
	}
}

/**
 * Move a failed live log entry to the dead letter queue.
 */
export async function moveLiveLogToDeadLetterQueue(
	entry: StreamLiveLogEntry,
	reason: string,
): Promise<void> {
	try {
		await appendToDeadLetterStream(
			entry.anonymous
				? ANONYMOUS_LIVE_LOG_DEAD_LETTER_STREAM
				: LIVE_LOG_DEAD_LETTER_STREAM,
			entry.anonymous ? NUMBERED : "*",
			"data",
			JSON.stringify(entry),
			"reason",
			reason,
			"originalStreamId",
			entry.streamId,
			...(entry.anonymous ? [] : ["failedAt", new Date().toISOString()]),
		);

		await acknowledgeAndDeleteEntries(entry.stream, LIVE_LOG_CONSUMER_GROUP, [
			entry.streamId,
		]);

		logger.warn("Moved live log entry to dead letter queue", {
			streamId: entry.streamId,
			deploymentId: entry.anonymous ? undefined : entry.deploymentId,
			reason,
			deliveryCount: entry.deliveryCount,
		});
	} catch (error) {
		logger.error(
			"Error moving live log entry to dead letter queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

// ============================================================================
// REQUEST LOG STREAM FUNCTIONS
// ============================================================================

/**
 * Initialize the consumer group for the request log stream.
 * Creates the group if it doesn't exist.
 */
export async function initRequestLogStreamConsumerGroup(): Promise<void> {
	try {
		await streamsRedisClient.xgroup(
			"CREATE",
			REQUEST_LOG_STREAM,
			REQUEST_LOG_CONSUMER_GROUP,
			"0",
			"MKSTREAM",
		);
		logger.info("Created request log stream consumer group", {
			stream: REQUEST_LOG_STREAM,
			group: REQUEST_LOG_CONSUMER_GROUP,
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes("BUSYGROUP")) {
			logger.debug("Request log stream consumer group already exists");
		} else {
			logger.error(
				"Error creating request log stream consumer group",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw error;
		}
	}
}

/**
 * Publish a request log entry to the Redis Stream using XADD.
 */
export async function publishRequestLogEntry(
	entry: QueuedRequestLogEntry,
): Promise<void> {
	try {
		await appendToStream(
			REQUEST_LOG_STREAM,
			"*",
			"data",
			JSON.stringify(entry),
		);
	} catch (error) {
		logger.error(
			"Error publishing request log entry to stream",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * Consume request log entries from the Redis Stream using XREADGROUP.
 * Messages are not removed until explicitly acknowledged.
 */
export async function consumeRequestLogEntries(
	batchSize = 100,
): Promise<StreamRequestLogEntry[]> {
	try {
		const entries: StreamRequestLogEntry[] = [];

		const results = await streamsRedisClient.xreadgroup(
			"GROUP",
			REQUEST_LOG_CONSUMER_GROUP,
			REQUEST_LOG_CONSUMER_NAME,
			"COUNT",
			batchSize,
			"BLOCK",
			100,
			"STREAMS",
			REQUEST_LOG_STREAM,
			">",
		);

		if (!results || results.length === 0) {
			return entries;
		}

		for (const streamResult of results) {
			const [, messages] = streamResult as [string, [string, string[]][]];
			if (!messages) {
				continue;
			}
			for (const message of messages) {
				const [messageId, fields] = message;
				if (!fields) {
					continue;
				}
				try {
					const dataIndex = fields.indexOf("data");
					if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
						const data = JSON.parse(
							fields[dataIndex + 1],
						) as QueuedRequestLogEntry;
						entries.push({
							...data,
							streamId: messageId,
						});
					}
				} catch {
					logger.error("Failed to parse request log entry from stream", {
						messageId,
					});
				}
			}
		}

		return entries;
	} catch (error) {
		// Handle NOGROUP error by auto-creating the consumer group
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			logger.info("Consumer group does not exist, creating it automatically", {
				stream: REQUEST_LOG_STREAM,
				group: REQUEST_LOG_CONSUMER_GROUP,
			});
			try {
				await initRequestLogStreamConsumerGroup();
			} catch (initError) {
				logger.error(
					"Failed to auto-create consumer group",
					initError instanceof Error ? initError : new Error(String(initError)),
				);
			}
			return [];
		}
		logger.error(
			"Error consuming request log entries from stream",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

/**
 * Acknowledge successfully processed request log messages.
 */
export async function acknowledgeRequestLogEntries(
	streamIds: string[],
): Promise<void> {
	if (streamIds.length === 0) {
		return;
	}

	try {
		await acknowledgeAndDeleteEntries(
			REQUEST_LOG_STREAM,
			REQUEST_LOG_CONSUMER_GROUP,
			streamIds,
		);
		logger.debug("Acknowledged request log entries", {
			count: streamIds.length,
		});
	} catch (error) {
		logger.error(
			"Error acknowledging request log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

interface PendingRequestLogMessageInfo {
	messageId: string;
	consumerName: string;
	idleTime: number;
	deliveryCount: number;
}

/**
 * Claim and return pending request log messages that have been idle for long enough.
 */
export async function claimPendingRequestLogEntries(
	baseMinIdleTimeMs = 60000,
	batchSize = 100,
): Promise<StreamRequestLogEntry[]> {
	try {
		const entries: StreamRequestLogEntry[] = [];

		const pendingInfo = await streamsRedisClient.xpending(
			REQUEST_LOG_STREAM,
			REQUEST_LOG_CONSUMER_GROUP,
			"-",
			"+",
			batchSize,
		);

		if (!pendingInfo || pendingInfo.length === 0) {
			return entries;
		}

		const pendingMessages: PendingRequestLogMessageInfo[] = [];
		const exceededRetryMessages: PendingRequestLogMessageInfo[] = [];

		for (const info of pendingInfo) {
			const [messageId, consumerName, idleTime, deliveryCount] = info as [
				string,
				string,
				number,
				number,
			];

			const msgInfo: PendingRequestLogMessageInfo = {
				messageId,
				consumerName,
				idleTime,
				deliveryCount,
			};

			if (deliveryCount > MAX_LOG_RETRY_COUNT) {
				exceededRetryMessages.push(msgInfo);
			} else {
				// Never claim below the caller's idle floor: a low delivery count
				// yields a backoff shorter than a slow insert, letting one replica
				// steal a batch another replica is still processing.
				const requiredIdleTime = Math.max(
					baseMinIdleTimeMs,
					calculateBackoffDelay(deliveryCount),
				);
				if (idleTime >= requiredIdleTime) {
					pendingMessages.push(msgInfo);
				}
			}
		}

		// Handle messages that exceeded retry limit
		if (exceededRetryMessages.length > 0) {
			for (const msgInfo of exceededRetryMessages) {
				try {
					const claimedMessages = await streamsRedisClient.xclaim(
						REQUEST_LOG_STREAM,
						REQUEST_LOG_CONSUMER_GROUP,
						REQUEST_LOG_CONSUMER_NAME,
						0,
						msgInfo.messageId,
					);

					if (claimedMessages && claimedMessages.length > 0) {
						const [messageId, fields] = claimedMessages[0] as [
							string,
							string[],
						];
						if (fields) {
							const dataIndex = fields.indexOf("data");
							if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
								const data = JSON.parse(
									fields[dataIndex + 1],
								) as QueuedRequestLogEntry;
								const entry: StreamRequestLogEntry = {
									...data,
									streamId: messageId,
									deliveryCount: msgInfo.deliveryCount,
								};
								await moveRequestLogToDeadLetterQueue(
									entry,
									`Exceeded max retry count of ${String(MAX_LOG_RETRY_COUNT)}`,
								);
							}
						}
					}
				} catch (dlqError) {
					logger.error(
						"Failed to move request log message to dead letter queue",
						dlqError instanceof Error ? dlqError : new Error(String(dlqError)),
					);
				}
			}
		}

		if (pendingMessages.length === 0) {
			return entries;
		}

		const messagesToClaim = pendingMessages.map((m) => m.messageId);
		const deliveryCountMap = new Map(
			pendingMessages.map((m) => [m.messageId, m.deliveryCount]),
		);

		const claimedMessages = await streamsRedisClient.xclaim(
			REQUEST_LOG_STREAM,
			REQUEST_LOG_CONSUMER_GROUP,
			REQUEST_LOG_CONSUMER_NAME,
			0,
			...messagesToClaim,
		);

		if (!claimedMessages || claimedMessages.length === 0) {
			return entries;
		}

		for (const message of claimedMessages) {
			const [messageId, fields] = message as [string, string[]];
			if (!fields) {
				continue;
			}

			try {
				const dataIndex = fields.indexOf("data");
				if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
					const data = JSON.parse(
						fields[dataIndex + 1],
					) as QueuedRequestLogEntry;
					entries.push({
						...data,
						streamId: messageId,
						deliveryCount: deliveryCountMap.get(messageId),
					});
				}
			} catch {
				logger.error("Failed to parse claimed request log entry from stream", {
					messageId,
				});
			}
		}

		if (entries.length > 0) {
			logger.info("Claimed pending request log entries from failed consumers", {
				count: entries.length,
				deliveryCounts: entries.map((e) => e.deliveryCount),
			});
		}

		return entries;
	} catch (error) {
		logger.error(
			"Error claiming pending request log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

/**
 * Get count of pending request log messages.
 */
export async function getPendingRequestLogCount(): Promise<number> {
	try {
		const info = await streamsRedisClient.xpending(
			REQUEST_LOG_STREAM,
			REQUEST_LOG_CONSUMER_GROUP,
		);
		if (Array.isArray(info) && info.length > 0) {
			return info[0] as number;
		}
		return 0;
	} catch (error) {
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			return 0;
		}
		logger.error(
			"Error getting pending request log count",
			error instanceof Error ? error : new Error(String(error)),
		);
		return 0;
	}
}

/**
 * Move a failed request log entry to the dead letter queue.
 */
export async function moveRequestLogToDeadLetterQueue(
	entry: StreamRequestLogEntry,
	reason: string,
): Promise<void> {
	try {
		await appendToDeadLetterStream(
			REQUEST_LOG_DEAD_LETTER_STREAM,
			"*",
			"data",
			JSON.stringify(entry),
			"reason",
			reason,
			"originalStreamId",
			entry.streamId,
			"failedAt",
			new Date().toISOString(),
		);

		await acknowledgeAndDeleteEntries(
			REQUEST_LOG_STREAM,
			REQUEST_LOG_CONSUMER_GROUP,
			[entry.streamId],
		);

		logger.warn("Moved request log entry to dead letter queue", {
			streamId: entry.streamId,
			deploymentId: entry.deploymentId,
			reason,
			deliveryCount: entry.deliveryCount,
		});
	} catch (error) {
		logger.error(
			"Error moving request log entry to dead letter queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

/**
 * When the oldest request or console line was added that still waits to be
 * stored, or null if none waits.
 */
export async function oldestWaitingLogTime(): Promise<Date | null> {
	const oldest = await Promise.all(
		[REQUEST_LOG_STREAM, LIVE_LOG_STREAM].map((stream) =>
			streamsRedisClient.xrange(stream, "-", "+", "COUNT", 1),
		),
	);
	const times = oldest.flatMap((entries) =>
		entries.map(([id]) => Number(id.split("-")[0])),
	);
	return times.length > 0 ? new Date(Math.min(...times)) : null;
}

const DEAD_LETTER_PAGE_SIZE = 500;

/**
 * Deletes the requests and console lines of these deployments that could not
 * be stored. Returns how many there were.
 */
export async function deleteDeadLetterLogs(
	deploymentIds: ReadonlySet<string>,
): Promise<number> {
	let deleted = 0;
	for (const stream of [
		REQUEST_LOG_DEAD_LETTER_STREAM,
		LIVE_LOG_DEAD_LETTER_STREAM,
	]) {
		let start = "-";
		for (;;) {
			const entries = await streamsRedisClient.xrange(
				stream,
				start,
				"+",
				"COUNT",
				DEAD_LETTER_PAGE_SIZE,
			);
			const ids = entries
				.filter(([, fields]) => {
					const data = fields[fields.indexOf("data") + 1];
					const { deploymentId } = JSON.parse(data) as {
						deploymentId?: string;
					};
					return deploymentId !== undefined && deploymentIds.has(deploymentId);
				})
				.map(([id]) => id);
			if (ids.length > 0) {
				deleted += await streamsRedisClient.xdel(stream, ...ids);
			}
			if (entries.length < DEAD_LETTER_PAGE_SIZE) {
				break;
			}
			start = `(${entries[entries.length - 1][0]}`;
		}
	}
	return deleted;
}

// ============================================================================
// DB USAGE LOG STREAM FUNCTIONS
// ============================================================================

export const DB_USAGE_LOG_STREAM = "db_usage_log_stream";
export const DB_USAGE_LOG_CONSUMER_GROUP = "db_usage_log_processors";
export const DB_USAGE_LOG_CONSUMER_NAME =
	process.env.HOSTNAME ?? `db_usage_consumer_${String(process.pid)}`;
export const DB_USAGE_LOG_DEAD_LETTER_STREAM = "db_usage_log_dead_letter";
// Usage of projects whose request logs are off, see ANONYMOUS_LIVE_LOG_STREAM.
export const ANONYMOUS_DB_USAGE_LOG_STREAM = "db_usage_log_anonymous_stream";
export const ANONYMOUS_DB_USAGE_LOG_DEAD_LETTER_STREAM =
	"db_usage_log_anonymous_dead_letter";
const DB_USAGE_LOG_STREAMS = [
	DB_USAGE_LOG_STREAM,
	ANONYMOUS_DB_USAGE_LOG_STREAM,
] as const;

export interface QueuedDbUsageLogEntry {
	id: string;
	createdAt: string;
	organizationId: string;
	databaseId: string;
	rowsRead: number;
	rowsWritten: number;
	price: string;
	metadata?: Record<string, unknown> | null;
	/** Must not tell when the call was made, except for the full hour. */
	anonymous?: boolean;
}

export interface StreamDbUsageLogEntry extends QueuedDbUsageLogEntry {
	stream: (typeof DB_USAGE_LOG_STREAMS)[number];
	streamId: string;
	deliveryCount?: number;
}

/**
 * An entry that was queued with its exact time, but must not tell it. Its
 * statement was queued as the app sent it: a comment may name a route or a
 * trace, so such a statement is left out of query insights.
 */
export function anonymousDbUsageLogEntry<T extends QueuedDbUsageLogEntry>(
	entry: T,
): T {
	const { metadata } = entry;
	const withoutStatement = {
		...metadata,
		queryText: undefined,
		queryHash: undefined,
		queryPlan: undefined,
		durationMs: undefined,
	};
	return {
		...entry,
		anonymous: true,
		createdAt: fullHour(new Date(entry.createdAt || Date.now())).toISOString(),
		metadata: /--|\/\*/.test(String(metadata?.queryText))
			? withoutStatement
			: metadata,
	};
}

export async function initDbUsageLogStreamConsumerGroup(): Promise<void> {
	for (const stream of DB_USAGE_LOG_STREAMS) {
		await createDbUsageLogConsumerGroup(stream);
	}
}

async function createDbUsageLogConsumerGroup(stream: string): Promise<void> {
	try {
		await streamsRedisClient.xgroup(
			"CREATE",
			stream,
			DB_USAGE_LOG_CONSUMER_GROUP,
			"0",
			"MKSTREAM",
		);
		logger.info("Created DB usage log stream consumer group", {
			stream,
			group: DB_USAGE_LOG_CONSUMER_GROUP,
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes("BUSYGROUP")) {
			logger.debug("DB usage log stream consumer group already exists");
		} else {
			logger.error(
				"Error creating DB usage log stream consumer group",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw error;
		}
	}
}

export async function publishDbUsageLogEntry(
	entry: QueuedDbUsageLogEntry,
): Promise<void> {
	try {
		await appendToStream(
			entry.anonymous ? ANONYMOUS_DB_USAGE_LOG_STREAM : DB_USAGE_LOG_STREAM,
			entry.anonymous ? NUMBERED : "*",
			"data",
			JSON.stringify(entry),
		);
	} catch (error) {
		logger.error(
			"Error publishing DB usage log entry to stream",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function consumeDbUsageLogEntries(
	batchSize = 100,
): Promise<StreamDbUsageLogEntry[]> {
	try {
		const entries: StreamDbUsageLogEntry[] = [];

		const results = await streamsRedisClient.xreadgroup(
			"GROUP",
			DB_USAGE_LOG_CONSUMER_GROUP,
			DB_USAGE_LOG_CONSUMER_NAME,
			"COUNT",
			batchSize,
			"BLOCK",
			100,
			"STREAMS",
			...DB_USAGE_LOG_STREAMS,
			...DB_USAGE_LOG_STREAMS.map(() => ">"),
		);

		if (!results || results.length === 0) {
			return entries;
		}

		for (const streamResult of results) {
			const [stream, messages] = streamResult as [
				StreamDbUsageLogEntry["stream"],
				[string, string[]][],
			];
			if (!messages) {
				continue;
			}
			for (const message of messages) {
				const [messageId, fields] = message;
				if (!fields) {
					continue;
				}
				try {
					const dataIndex = fields.indexOf("data");
					if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
						const data = JSON.parse(
							fields[dataIndex + 1],
						) as QueuedDbUsageLogEntry;
						entries.push({ ...data, stream, streamId: messageId });
					}
				} catch {
					logger.error("Failed to parse DB usage log entry from stream", {
						messageId,
					});
				}
			}
		}

		return entries;
	} catch (error) {
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			logger.info("Consumer group does not exist, creating it automatically", {
				streams: DB_USAGE_LOG_STREAMS,
				group: DB_USAGE_LOG_CONSUMER_GROUP,
			});
			try {
				await initDbUsageLogStreamConsumerGroup();
			} catch (initError) {
				logger.error(
					"Failed to auto-create consumer group",
					initError instanceof Error ? initError : new Error(String(initError)),
				);
			}
			return [];
		}
		logger.error(
			"Error consuming DB usage log entries from stream",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

export async function acknowledgeDbUsageLogEntries(
	entries: Pick<StreamDbUsageLogEntry, "stream" | "streamId">[],
): Promise<void> {
	try {
		for (const stream of DB_USAGE_LOG_STREAMS) {
			const streamIds = entries
				.filter((entry) => entry.stream === stream)
				.map((entry) => entry.streamId);
			if (streamIds.length > 0) {
				await acknowledgeAndDeleteEntries(
					stream,
					DB_USAGE_LOG_CONSUMER_GROUP,
					streamIds,
				);
			}
		}
		logger.debug("Acknowledged DB usage log entries", {
			count: entries.length,
		});
	} catch (error) {
		logger.error(
			"Error acknowledging DB usage log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

/**
 * `isAnonymous` is asked about an entry that is given up, which would otherwise
 * be kept with its exact time.
 */
export async function claimPendingDbUsageLogEntries(
	baseMinIdleTimeMs = 60000,
	batchSize = 100,
	isAnonymous?: (entry: QueuedDbUsageLogEntry) => Promise<boolean>,
): Promise<StreamDbUsageLogEntry[]> {
	const entries: StreamDbUsageLogEntry[] = [];
	for (const stream of DB_USAGE_LOG_STREAMS) {
		entries.push(
			...(await claimPendingDbUsageOfStream(
				stream,
				baseMinIdleTimeMs,
				batchSize,
				isAnonymous,
			)),
		);
	}
	return entries;
}

async function claimPendingDbUsageOfStream(
	stream: StreamDbUsageLogEntry["stream"],
	baseMinIdleTimeMs: number,
	batchSize: number,
	isAnonymous?: (entry: QueuedDbUsageLogEntry) => Promise<boolean>,
): Promise<StreamDbUsageLogEntry[]> {
	try {
		const entries: StreamDbUsageLogEntry[] = [];

		const pendingInfo = await streamsRedisClient.xpending(
			stream,
			DB_USAGE_LOG_CONSUMER_GROUP,
			"-",
			"+",
			batchSize,
		);

		if (!pendingInfo || pendingInfo.length === 0) {
			return entries;
		}

		const pendingMessages: {
			messageId: string;
			consumerName: string;
			idleTime: number;
			deliveryCount: number;
		}[] = [];
		const exceededRetryMessages: typeof pendingMessages = [];

		for (const info of pendingInfo) {
			const [messageId, consumerName, idleTime, deliveryCount] = info as [
				string,
				string,
				number,
				number,
			];
			const msgInfo = { messageId, consumerName, idleTime, deliveryCount };
			if (deliveryCount > MAX_LOG_RETRY_COUNT) {
				exceededRetryMessages.push(msgInfo);
			} else if (
				idleTime >=
				Math.max(baseMinIdleTimeMs, calculateBackoffDelay(deliveryCount))
			) {
				pendingMessages.push(msgInfo);
			}
		}

		for (const msgInfo of exceededRetryMessages) {
			try {
				const claimed = await streamsRedisClient.xclaim(
					stream,
					DB_USAGE_LOG_CONSUMER_GROUP,
					DB_USAGE_LOG_CONSUMER_NAME,
					0,
					msgInfo.messageId,
				);
				if (claimed && claimed.length > 0) {
					const [messageId, fields] = claimed[0] as [string, string[]];
					if (fields) {
						const dataIndex = fields.indexOf("data");
						if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
							const data = JSON.parse(
								fields[dataIndex + 1],
							) as QueuedDbUsageLogEntry;
							const anonymous = data.anonymous ?? (await isAnonymous?.(data));
							await moveDbUsageLogToDeadLetterQueue(
								{
									...(anonymous ? anonymousDbUsageLogEntry(data) : data),
									stream,
									streamId: messageId,
									deliveryCount: msgInfo.deliveryCount,
								},
								`Exceeded max retry count of ${String(MAX_LOG_RETRY_COUNT)}`,
							);
						}
					}
				}
			} catch (dlqError) {
				logger.error(
					"Failed to move DB usage log message to dead letter queue",
					dlqError instanceof Error ? dlqError : new Error(String(dlqError)),
				);
			}
		}

		if (pendingMessages.length === 0) {
			return entries;
		}

		const messagesToClaim = pendingMessages.map((m) => m.messageId);
		const deliveryCountMap = new Map(
			pendingMessages.map((m) => [m.messageId, m.deliveryCount]),
		);

		const claimedMessages = await streamsRedisClient.xclaim(
			stream,
			DB_USAGE_LOG_CONSUMER_GROUP,
			DB_USAGE_LOG_CONSUMER_NAME,
			0,
			...messagesToClaim,
		);

		if (!claimedMessages || claimedMessages.length === 0) {
			return entries;
		}

		for (const message of claimedMessages) {
			const [messageId, fields] = message as [string, string[]];
			if (!fields) {
				continue;
			}
			try {
				const dataIndex = fields.indexOf("data");
				if (dataIndex !== -1 && dataIndex + 1 < fields.length) {
					const data = JSON.parse(
						fields[dataIndex + 1],
					) as QueuedDbUsageLogEntry;
					entries.push({
						...data,
						stream,
						streamId: messageId,
						deliveryCount: deliveryCountMap.get(messageId),
					});
				}
			} catch {
				logger.error("Failed to parse claimed DB usage log entry from stream", {
					messageId,
				});
			}
		}

		if (entries.length > 0) {
			logger.info(
				"Claimed pending DB usage log entries from failed consumers",
				{ count: entries.length },
			);
		}

		return entries;
	} catch (error) {
		logger.error(
			"Error claiming pending DB usage log entries",
			error instanceof Error ? error : new Error(String(error)),
		);
		return [];
	}
}

export async function getPendingDbUsageLogCount(): Promise<number> {
	let count = 0;
	for (const stream of DB_USAGE_LOG_STREAMS) {
		count += await countPendingDbUsageOfStream(stream);
	}
	return count;
}

async function countPendingDbUsageOfStream(stream: string): Promise<number> {
	try {
		const info = await streamsRedisClient.xpending(
			stream,
			DB_USAGE_LOG_CONSUMER_GROUP,
		);
		if (Array.isArray(info) && info.length > 0) {
			return info[0] as number;
		}
		return 0;
	} catch (error) {
		if (error instanceof Error && error.message.includes("NOGROUP")) {
			return 0;
		}
		logger.error(
			"Error getting pending DB usage log count",
			error instanceof Error ? error : new Error(String(error)),
		);
		return 0;
	}
}

export async function moveDbUsageLogToDeadLetterQueue(
	entry: StreamDbUsageLogEntry,
	reason: string,
): Promise<void> {
	const { anonymous } = entry;
	try {
		await appendToDeadLetterStream(
			anonymous
				? ANONYMOUS_DB_USAGE_LOG_DEAD_LETTER_STREAM
				: DB_USAGE_LOG_DEAD_LETTER_STREAM,
			anonymous ? NUMBERED : "*",
			"data",
			JSON.stringify(anonymous ? { ...entry, streamId: undefined } : entry),
			"reason",
			reason,
			...(anonymous
				? []
				: [
						"originalStreamId",
						entry.streamId,
						"failedAt",
						new Date().toISOString(),
					]),
		);
		await acknowledgeAndDeleteEntries(
			entry.stream,
			DB_USAGE_LOG_CONSUMER_GROUP,
			[entry.streamId],
		);
		logger.warn("Moved DB usage log entry to dead letter queue", {
			streamId: anonymous ? undefined : entry.streamId,
			organizationId: anonymous ? undefined : entry.organizationId,
			reason,
			deliveryCount: entry.deliveryCount,
		});
	} catch (error) {
		logger.error(
			"Error moving DB usage log entry to dead letter queue",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

export async function publishToQueue(
	queue: string,
	message: unknown,
): Promise<void> {
	try {
		await streamsRedisClient.lpush(queue, JSON.stringify(message));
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
		const result = await streamsRedisClient.rpop(queue, 10);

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

export function closeRedisClient(): void {
	aiUsageRedisClient.disconnect();
	requestCounterRedisClient.disconnect();
	try {
		redisClient.disconnect();
		streamsRedisClient.disconnect();
		logger.info("Redis clients disconnected");
	} catch (error) {
		logger.error(
			"Error disconnecting Redis client",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
