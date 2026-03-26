import { createAgent, defineTool } from "@meetploy/agent-sdk";

import type {
	AgentContext,
	Messenger,
	PartialMessage,
	PloyEnv,
} from "@meetploy/agent-sdk";

// ── Custom tool example ──

const echoTool = defineTool({
	name: "echo",
	description: "Echoes back the input text. Useful for testing.",
	parameters: {
		type: "object",
		properties: {
			text: { type: "string", description: "The text to echo back" },
		},
		required: ["text"],
	},
	execute(args) {
		return Promise.resolve(`Echo: ${args.text}`);
	},
});

// ── HTTP Messenger (for testing) ──

class HttpMessenger implements Messenger {
	private responses: Array<{ type: string; data: unknown }> = [];

	public sendMessage(chatId: string, text: string): Promise<void> {
		this.responses.push({ type: "message", data: { chatId, text } });
		return Promise.resolve();
	}

	public sendDocument(
		chatId: string,
		filename: string,
		_content: string | Uint8Array,
		caption?: string,
	): Promise<void> {
		this.responses.push({
			type: "document",
			data: { chatId, filename, caption },
		});
		return Promise.resolve();
	}

	public sendTypingIndicator(chatId: string): Promise<void> {
		this.responses.push({ type: "typing", data: { chatId } });
		return Promise.resolve();
	}

	public sendPartialMessage(
		chatId: string,
		partial: PartialMessage,
	): Promise<void> {
		this.responses.push({
			type: "partial",
			data: { chatId, key: partial.key, text: partial.text },
		});
		return Promise.resolve();
	}

	public getResponses(): Array<{ type: string; data: unknown }> {
		return this.responses;
	}
}

// ── Request handler ──

async function httpHandler(
	req: Request,
	_env: PloyEnv,
	agent: AgentContext,
): Promise<Response> {
	const url = new URL(req.url);

	// POST /chat — send a message to the agent
	if (req.method === "POST" && url.pathname === "/chat") {
		const body = (await req.json()) as {
			userId: string;
			chatId: string;
			text: string;
		};

		const messenger = new HttpMessenger();

		await agent.handleMessage({
			userId: body.userId,
			chatId: body.chatId,
			platform: "http",
			text: body.text,
			messenger,
		});

		return Response.json({
			ok: true,
			responses: messenger.getResponses(),
		});
	}

	// GET /state?userId=X&key=Y — read agent state directly
	if (req.method === "GET" && url.pathname === "/state") {
		const userId = url.searchParams.get("userId");
		const key = url.searchParams.get("key");
		if (!userId || !key) {
			return Response.json(
				{ error: "userId and key required" },
				{ status: 400 },
			);
		}
		const value = await agent.state.get(`agent:workspace:${userId}`);
		return Response.json({ value });
	}

	// POST /command — execute a command
	if (req.method === "POST" && url.pathname === "/command") {
		const body = (await req.json()) as {
			userId: string;
			chatId: string;
			command: string;
			arg?: string;
		};

		let reply: string;
		switch (body.command) {
			case "reset":
				reply = await agent.commands.reset(body.userId, body.chatId);
				break;
			case "debug":
				reply = await agent.commands.debug(body.userId, body.chatId);
				break;
			case "tools":
				reply = await agent.commands.listTools(body.userId);
				break;
			default:
				reply = "Unknown command.";
		}

		return Response.json({ reply });
	}

	// GET /response?userId=X&chatId=Y — poll for workflow response
	if (req.method === "GET" && url.pathname === "/response") {
		const userId = url.searchParams.get("userId");
		const chatId = url.searchParams.get("chatId");
		if (!userId || !chatId) {
			return Response.json(
				{ error: "userId and chatId required" },
				{ status: 400 },
			);
		}
		const responseKey = `agent:response:${userId}:${chatId}`;
		const response = await agent.state.get(responseKey);
		if (response) {
			// Clear after reading
			await agent.state.delete(responseKey);
		}
		return Response.json({ response });
	}

	// GET /workspace?userId=X — get the workspace for debugging
	if (req.method === "GET" && url.pathname === "/workspace") {
		const userId = url.searchParams.get("userId");
		if (!userId) {
			return Response.json({ error: "userId required" }, { status: 400 });
		}
		const raw = await agent.state.get(`agent:workspace:${userId}`);
		if (!raw) {
			return Response.json({ workspace: null });
		}
		return Response.json({ workspace: JSON.parse(raw) as unknown });
	}

	return new Response("Agent SDK E2E Example", { status: 200 });
}

// ── Create the agent ──

export default createAgent({
	model: "auto",
	streaming: {
		enabled: true,
	},
	systemPrompt:
		"You are a helpful test assistant. Keep responses short and concise.",
	features: {
		memory: true,
		artifacts: true,
		scheduling: true,
		mcp: true,
	},
	tools: [echoTool],
	handle: httpHandler,
	hooks: {
		onRunPartial(_ctx, _partial) {
			return Promise.resolve();
		},
		onRunComplete(_ctx, _response) {
			return Promise.resolve();
		},
		onRunError(_ctx, _error) {
			return Promise.resolve();
		},
	},
});
