import { NextResponse } from "next/server";

/**
 * Queue handler endpoint for development mode.
 *
 * In production, queue messages are delivered to the ploy.ts handler via workerd.
 * In development with Next.js, this endpoint receives queue messages from
 * the emulator's queue processor.
 */
export async function POST(request: Request) {
	try {
		// Extract queue headers
		const queueName = request.headers.get("X-Ploy-Queue-Name");
		const messageId = request.headers.get("X-Ploy-Message-Id");
		const deliveryId = request.headers.get("X-Ploy-Delivery-Id");
		const attempt = request.headers.get("X-Ploy-Message-Attempt");

		// Parse the message payload
		const payload = await request.json();

		// Log the message processing (simulating what ploy.ts would do)
		// eslint-disable-next-line no-console
		console.log("[Queue Handler] Processing message:", {
			queueName,
			messageId,
			deliveryId,
			attempt,
			payload,
		});

		// In a real application, you would process the message here
		// For this example, we just acknowledge receipt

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
