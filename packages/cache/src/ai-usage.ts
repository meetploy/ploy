import { aiUsageRedisClient, NUMBERED } from "./redis.js";

import type { AIUsageEvent } from "@meetploy/shared";

export const AI_USAGE_STREAM = "ai_usage_stream";
// Requests of projects whose request logs are off, see NUMBERED.
export const ANONYMOUS_AI_USAGE_STREAM = "ai_usage_anonymous_stream";
const STREAMS = [AI_USAGE_STREAM, ANONYMOUS_AI_USAGE_STREAM] as const;
type Stream = (typeof STREAMS)[number];
const GROUP = "ai_usage_processors";
const CONSUMER = `${process.env.HOSTNAME ?? "worker"}_${String(process.pid)}`;
const claimCursors: Record<Stream, string> = {
	[AI_USAGE_STREAM]: "0-0",
	[ANONYMOUS_AI_USAGE_STREAM]: "0-0",
};

export async function initAIUsageStream(): Promise<void> {
	for (const stream of STREAMS) {
		try {
			await aiUsageRedisClient.xgroup("CREATE", stream, GROUP, "0", "MKSTREAM");
		} catch (error) {
			if (!(error instanceof Error && error.message.includes("BUSYGROUP"))) {
				throw error;
			}
		}
	}
}

export async function publishAIUsage(event: AIUsageEvent): Promise<void> {
	// Billing events must survive consumer outages: never trim unacknowledged
	// entries by age or stream length. Redis write failure triggers DB fallback.
	await aiUsageRedisClient.xadd(
		event.anonymous ? ANONYMOUS_AI_USAGE_STREAM : AI_USAGE_STREAM,
		event.anonymous ? NUMBERED : "*",
		"data",
		JSON.stringify(event),
	);
}

export interface QueuedAIUsage {
	stream: Stream;
	streamId: string;
	event: AIUsageEvent;
}

type Messages = [string, string[]][];

export async function consumeAIUsage(
	pending = false,
): Promise<QueuedAIUsage[]> {
	const results: [Stream, Messages][] = [];
	if (pending) {
		for (const stream of STREAMS) {
			const [cursor, messages] = (await aiUsageRedisClient.xautoclaim(
				stream,
				GROUP,
				CONSUMER,
				60_000,
				claimCursors[stream],
				"COUNT",
				100,
			)) as [string, Messages];
			claimCursors[stream] = cursor;
			results.push([stream, messages]);
		}
	} else {
		const result = await aiUsageRedisClient.xreadgroup(
			"GROUP",
			GROUP,
			CONSUMER,
			"COUNT",
			100,
			"STREAMS",
			...STREAMS,
			...STREAMS.map(() => ">"),
		);
		results.push(...((result ?? []) as [Stream, Messages][]));
	}
	return results.flatMap(([stream, messages]) =>
		messages.map(([streamId, fields]) => {
			const index = fields.indexOf("data");
			if (index < 0) {
				throw new Error("Invalid AI usage event");
			}
			return {
				stream,
				streamId,
				event: JSON.parse(fields[index + 1]) as AIUsageEvent,
			};
		}),
	);
}

export async function acknowledgeAIUsage({
	stream,
	streamId,
}: Pick<QueuedAIUsage, "stream" | "streamId">): Promise<void> {
	const results = await aiUsageRedisClient
		.multi()
		.xack(stream, GROUP, streamId)
		.xdel(stream, streamId)
		.exec();
	if (!results || results.some(([error]) => error)) {
		throw new Error("AI usage acknowledgement failed");
	}
}
