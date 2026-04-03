export default {
	async fetch(request, env) {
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

	async message(event) {
		if ("messages" in event) {
			// eslint-disable-next-line no-console
			console.log("Received batch:", {
				queue: event.queueName,
				size: event.messages.length,
				ids: event.messages.map((message) => message.id),
			});
			return;
		}

		// eslint-disable-next-line no-console
		console.log("Received message:", {
			id: event.id,
			queue: event.queueName,
			payload: event.payload,
			attempt: event.attempt,
		});
	},
} satisfies Ploy;
