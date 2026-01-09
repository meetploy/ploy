interface QueueBinding {
	send: (
		payload: unknown,
		opts?: { delaySeconds?: number },
	) => Promise<{ messageId: string }>;
	sendBatch: (
		messages: Array<{ payload: unknown; delaySeconds?: number }>,
	) => Promise<{ messageIds: string[] }>;
}

interface Env {
	TASKS: QueueBinding;
}

interface MessageEvent {
	id: string;
	queueName: string;
	payload: unknown;
	attempt: number;
	timestamp: Date;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/send") {
			const { messageId } = await env.TASKS.send({
				task: "process",
				timestamp: Date.now(),
			});
			return Response.json({ messageId });
		}

		if (url.pathname === "/send-delayed") {
			const { messageId } = await env.TASKS.send(
				{ task: "delayed" },
				{ delaySeconds: 5 },
			);
			return Response.json({ messageId });
		}

		if (url.pathname === "/batch") {
			const { messageIds } = await env.TASKS.sendBatch([
				{ payload: { task: "batch-1" } },
				{ payload: { task: "batch-2" } },
				{ payload: { task: "batch-3" } },
			]);
			return Response.json({ messageIds });
		}

		const baseUrl = new URL(request.url).origin;
		const doc = `# Queue Simple Example

## Available Routes

### GET /send
Send a single message to the queue.

\`\`\`bash
curl ${baseUrl}/send
\`\`\`

### GET /send-delayed
Send a message with a 5-second delay.

\`\`\`bash
curl ${baseUrl}/send-delayed
\`\`\`

### GET /batch
Send 3 messages at once.

\`\`\`bash
curl ${baseUrl}/batch
\`\`\`
`;
		return new Response(doc, {
			headers: { "Content-Type": "text/markdown" },
		});
	},

	async message(event: MessageEvent): Promise<void> {
		// eslint-disable-next-line no-console
		console.log("Received message:", {
			id: event.id,
			queue: event.queueName,
			payload: event.payload,
			attempt: event.attempt,
		});
	},
};
