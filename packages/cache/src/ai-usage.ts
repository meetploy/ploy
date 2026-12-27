import { aiUsageRedisClient } from "./redis.js";

import type { AIUsageEvent } from "@meetploy/shared";

export const AI_USAGE_STREAM = "ai_usage_stream";
const GROUP = "ai_usage_processors";
const CONSUMER = `${process.env.HOSTNAME ?? "worker"}_${String(process.pid)}`;
let claimCursor = "0-0";

export async function initAIUsageStream(): Promise<void> {
	try {
		await aiUsageRedisClient.xgroup(
			"CREATE",
			AI_USAGE_STREAM,
			GROUP,
			"0",
			"MKSTREAM",
		);
	} catch (error) {
		if (!(error instanceof Error && error.message.includes("BUSYGROUP"))) {
			throw error;
		}
	}
}

export async function publishAIUsage(event: AIUsageEvent): Promise<void> {
	// Billing events must survive consumer outages: never trim unacknowledged
	// entries by age or stream length. Redis write failure triggers DB fallback.
	await aiUsageRedisClient.xadd(
		AI_USAGE_STREAM,
		"*",
		"data",
		JSON.stringify(event),
	);
}

export interface QueuedAIUsage {
	streamId: string;
	event: AIUsageEvent;
}

export async function consumeAIUsage(
	pending = false,
): Promise<QueuedAIUsage[]> {
	let messages: [string, string[]][];
	if (pending) {
		const result = await aiUsageRedisClient.xautoclaim(
			AI_USAGE_STREAM,
			GROUP,
			CONSUMER,
			60_000,
			claimCursor,
			"COUNT",
			100,
		);
		claimCursor = result[0] as string;
		messages = result[1] as [string, string[]][];
	} else {
		const result = await aiUsageRedisClient.xreadgroup(
			"GROUP",
			GROUP,
			CONSUMER,
			"COUNT",
			100,
			"STREAMS",
			AI_USAGE_STREAM,
			">",
		);
		messages =
			(result?.[0] as [string, [string, string[]][]] | undefined)?.[1] ?? [];
	}
	return messages.map(([streamId, fields]) => {
		const index = fields.indexOf("data");
		if (index < 0) {
			throw new Error("Invalid AI usage event");
		}
		return { streamId, event: JSON.parse(fields[index + 1]) as AIUsageEvent };
	});
}

export async function acknowledgeAIUsage(streamId: string): Promise<void> {
	const results = await aiUsageRedisClient
		.multi()
		.xack(AI_USAGE_STREAM, GROUP, streamId)
		.xdel(AI_USAGE_STREAM, streamId)
		.exec();
	if (!results || results.some(([error]) => error)) {
		throw new Error("AI usage acknowledgement failed");
	}
}
