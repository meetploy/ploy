import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

import ploy from "../../ploy";

import type { QueueMessageEvent, ExecutionContext } from "@meetploy/types";

/**
 * Queue handler endpoint for development mode.
 *
 * This endpoint receives queue messages from the emulator's queue processor
 * and invokes the actual ploy.ts message handler, just like workerd does in production.
 */
export async function POST(request: Request) {
	try {
		// Extract queue headers
		const queueName = request.headers.get("X-Ploy-Queue-Name");
		const messageId = request.headers.get("X-Ploy-Message-Id");
		const attempt = request.headers.get("X-Ploy-Message-Attempt");

		if (!queueName || !messageId) {
			return NextResponse.json(
				{ success: false, error: "Missing queue headers" },
				{ status: 400 },
			);
		}

		// Parse the message payload
		const payload = await request.json();

		// Get the Ploy context (env bindings)
		const { env } = getPloyContext();

		// Create the queue message event matching the production interface
		const event: QueueMessageEvent = {
			id: messageId,
			queueName,
			payload,
			attempt: parseInt(attempt || "1", 10),
		};

		// Create a minimal execution context
		const ctx: ExecutionContext = {
			waitUntil: () => {},
			passThroughOnException: () => {},
		};

		// Invoke the actual ploy.ts message handler
		if (ploy.message) {
			await ploy.message(event, env as PloyEnv, ctx);
		}

		return NextResponse.json({
			success: true,
			processed: true,
			messageId,
		});
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Queue Handler] Error:", error);
		return NextResponse.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}
