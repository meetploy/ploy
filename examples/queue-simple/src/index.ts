/**
 * Queue Simple Example
 *
 * Demonstrates using Ploy's message queue to process background tasks.
 * Messages are sent via env.QUEUE.send() and received in the message() handler.
 */

interface Env {
	QUEUE: {
		send: (
			queueName: string,
			payload: unknown,
			options?: { delaySeconds?: number },
		) => Promise<{ messageId: string }>;
		sendBatch: (
			queueName: string,
			messages: Array<{ payload: unknown; delaySeconds?: number }>,
		) => Promise<{ messageIds: string[] }>;
	};
}

interface MessageEvent {
	queueName: string;
	payload: unknown;
	messageId: string;
	attempt: number;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/send" && request.method === "POST") {
			// Send a message to the queue
			const body = await request.json();
			const result = await env.QUEUE.send("tasks", body);
			return Response.json({
				success: true,
				messageId: result.messageId,
			});
		}

		if (url.pathname === "/send-delayed" && request.method === "POST") {
			// Send a delayed message (processes after 30 seconds)
			const body = await request.json();
			const result = await env.QUEUE.send("tasks", body, { delaySeconds: 30 });
			return Response.json({
				success: true,
				messageId: result.messageId,
				delayedUntil: new Date(Date.now() + 30000).toISOString(),
			});
		}

		if (url.pathname === "/send-batch" && request.method === "POST") {
			// Send multiple messages at once
			const result = await env.QUEUE.sendBatch("tasks", [
				{ payload: { task: "task1" } },
				{ payload: { task: "task2" } },
				{ payload: { task: "task3" }, delaySeconds: 10 },
			]);
			return Response.json({
				success: true,
				messageIds: result.messageIds,
			});
		}

		return Response.json({
			endpoints: {
				"POST /send": "Send a message to the queue",
				"POST /send-delayed": "Send a message with 30 second delay",
				"POST /send-batch": "Send multiple messages at once",
			},
		});
	},

	// Message handler - called for each message delivered from the queue
	async message(event: MessageEvent): Promise<void> {
		// Access message properties:
		// - event.messageId: unique message identifier
		// - event.queueName: the queue this message came from
		// - event.attempt: retry attempt number (starts at 1)
		// - event.payload: the message data
		void event;

		// Simulate some processing work
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});

		// If you throw an error, the message will be retried
		// After max retries, it goes to the dead letter queue
	},
};
