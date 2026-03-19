import { clearActiveRunLock, createActiveRunLock } from "@/run-lock.js";
import { createStateManager } from "@/state-manager.js";
import { buildOpenAITools, executeTool } from "@/tools.js";
import {
	buildConversationSummaryBlock,
	buildMemoryBlock,
	createDefaultWorkspace,
	loadWorkspace,
	saveWorkspace,
	updateWorkspace,
} from "@/workspace.js";

import type { InternalToolContext } from "@/tools.js";
import type {
	AgentConfig,
	AgentRunInput,
	ChatMessage,
	ContextCompressionConfig,
	HookContext,
	Messenger,
	PloyEnv,
	RunPartial,
	StateManager,
	StreamingConfig,
	ToolCall,
	Workspace,
} from "@/types.js";
import type { WorkflowContext } from "@meetploy/types";

const TAG = "[@meetploy/agent-sdk]";

interface AiResponse {
	choices: Array<{
		message: {
			role: string;
			content: string | null;
			tool_calls?: ToolCall[];
		};
		finish_reason: string | null;
	}>;
}

interface StreamingChunk {
	choices?: Array<{
		delta?: {
			content?: string;
			tool_calls?: Array<{
				index: number;
				id?: string;
				type?: "function";
				function?: {
					name?: string;
					arguments?: string;
				};
			}>;
		};
		finish_reason?: string | null;
	}>;
}

interface ToolCallDelta {
	index: number;
	id?: string;
	type?: "function";
	function?: {
		name?: string;
		arguments?: string;
	};
}

interface PartialEmitter {
	push: (text: string, delta: string, force?: boolean) => Promise<void>;
}

const DEFAULT_STREAMING_CONFIG: Required<StreamingConfig> = {
	enabled: false,
	throttleMs: 400,
	minCharsDelta: 24,
	maxPartialLength: 4096,
};

const STREAMING_UNSUPPORTED_STATUSES = new Set([400, 404, 405, 415, 422, 501]);
const DEFAULT_CONTEXT_COMPRESSION = {
	enabled: false,
	preserveRecentMessages: 12,
} satisfies Pick<
	Required<ContextCompressionConfig>,
	"enabled" | "preserveRecentMessages"
>;
const DEFAULT_SUMMARY_PROMPT = `You compress prior conversation history for another assistant call.

Existing summary:
{summary}

Older messages to summarize:
{messages}

Write a concise summary that preserves user goals, preferences, constraints, decisions, unfinished work, and any factual details the assistant will need next.`;

/**
 * Resolve the system prompt — it can be a string or an async function.
 */
async function resolveSystemPrompt(
	config: AgentConfig,
	userId: string,
): Promise<string> {
	if (typeof config.systemPrompt === "function") {
		return await config.systemPrompt(userId);
	}
	return config.systemPrompt;
}

function getStreamingConfig(
	config?: StreamingConfig,
): Required<StreamingConfig> {
	return {
		enabled: config?.enabled ?? DEFAULT_STREAMING_CONFIG.enabled,
		throttleMs: config?.throttleMs ?? DEFAULT_STREAMING_CONFIG.throttleMs,
		minCharsDelta:
			config?.minCharsDelta ?? DEFAULT_STREAMING_CONFIG.minCharsDelta,
		maxPartialLength:
			config?.maxPartialLength ?? DEFAULT_STREAMING_CONFIG.maxPartialLength,
	};
}

function getContextCompressionConfig(
	config?: ContextCompressionConfig,
): Required<ContextCompressionConfig> | null {
	if (!config?.enabled) {
		return null;
	}

	return {
		enabled: true,
		maxTokens: config.maxTokens,
		summaryModel: config.summaryModel ?? "",
		preserveRecentMessages:
			config.preserveRecentMessages ??
			DEFAULT_CONTEXT_COMPRESSION.preserveRecentMessages,
		summaryPrompt: config.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT,
	};
}

function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

function estimateMessageTokens(message: ChatMessage): number {
	const toolCallsText =
		message.tool_calls
			?.map((toolCall) => JSON.stringify(toolCall))
			.join("\n") ?? "";
	return estimateTextTokens(
		[
			message.role,
			message.name ?? "",
			message.tool_call_id ?? "",
			message.content ?? "",
			toolCallsText,
		].join("\n"),
	);
}

function estimatePromptTokens(params: {
	systemPrompt: string;
	messages: ChatMessage[];
}): number {
	const { systemPrompt, messages } = params;
	return (
		estimateTextTokens(systemPrompt) +
		messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
	);
}

function formatMessagesForSummary(messages: ChatMessage[]): string {
	return messages
		.map((message) => {
			const content = message.content ?? "";
			const toolCalls =
				message.tool_calls?.length && message.tool_calls.length > 0
					? `\nTool calls: ${JSON.stringify(message.tool_calls)}`
					: "";
			const toolResult = message.tool_call_id
				? `\nTool call ID: ${message.tool_call_id}`
				: "";
			return `[${message.role}] ${content}${toolCalls}${toolResult}`.trim();
		})
		.join("\n\n");
}

function buildSummaryPrompt(params: {
	config: Required<ContextCompressionConfig>;
	existingSummary: string | null;
	messages: ChatMessage[];
}): string {
	const { config, existingSummary, messages } = params;
	const transcript = formatMessagesForSummary(messages);
	return config.summaryPrompt
		.replaceAll("{summary}", existingSummary ?? "None.")
		.replaceAll("{messages}", transcript);
}

function buildRuntimeSystemPrompt(
	basePrompt: string,
	workspace: Workspace,
): string {
	const memoryBlock = buildMemoryBlock(workspace);
	const summaryBlock = buildConversationSummaryBlock(workspace);
	return basePrompt + memoryBlock + summaryBlock;
}

async function maybeCompressConversation(params: {
	config: AgentConfig;
	env: PloyEnv;
	userId: string;
	model: string;
	basePrompt: string;
	workspace: Workspace;
	state: StateManager;
}): Promise<Workspace> {
	const { config, env, userId, model, basePrompt, workspace, state } = params;
	const compression = getContextCompressionConfig(config.contextCompression);
	if (!compression) {
		if (workspace.messages.length > 50) {
			// eslint-disable-next-line no-console
			console.debug(
				TAG,
				"trimming conversation history from " +
					String(workspace.messages.length) +
					" to 50 messages",
				{ userId },
			);
			workspace.messages = workspace.messages.slice(-50);
			await saveWorkspace(state, workspace);
		}
		return workspace;
	}

	const systemPrompt = buildRuntimeSystemPrompt(basePrompt, workspace);
	const estimatedTokens = estimatePromptTokens({
		systemPrompt,
		messages: workspace.messages,
	});
	if (estimatedTokens <= compression.maxTokens) {
		return workspace;
	}

	if (workspace.messages.length <= compression.preserveRecentMessages) {
		// eslint-disable-next-line no-console
		console.warn(
			TAG,
			"context compression threshold exceeded but no messages are eligible for summarization",
			{
				userId,
				estimatedTokens,
				maxTokens: compression.maxTokens,
				messageCount: workspace.messages.length,
			},
		);
		return workspace;
	}

	const splitIndex = Math.max(
		workspace.messages.length - compression.preserveRecentMessages,
		1,
	);
	const messagesToSummarize = workspace.messages.slice(0, splitIndex);
	const recentMessages = workspace.messages.slice(splitIndex);

	// eslint-disable-next-line no-console
	console.debug(TAG, "compressing conversation history", {
		userId,
		estimatedTokens,
		maxTokens: compression.maxTokens,
		summarizedMessages: messagesToSummarize.length,
		preservedMessages: recentMessages.length,
	});

	const summaryResponse = await callAiNonStreaming({
		env,
		userId,
		model: compression.summaryModel || model,
		messages: [
			{
				role: "system",
				content: "You summarize conversation history for context compression.",
			},
			{
				role: "user",
				content: buildSummaryPrompt({
					config: compression,
					existingSummary: workspace.conversationSummary,
					messages: messagesToSummarize,
				}),
			},
		],
		tools: [],
	});

	const summary = summaryResponse.choices[0]?.message.content?.trim();
	if (!summary) {
		throw new Error("Context compression failed: summarizer returned no text");
	}

	workspace.conversationSummary = summary;
	workspace.messages = recentMessages;
	await saveWorkspace(state, workspace);
	return workspace;
}

function buildAiRequest(
	env: PloyEnv,
	body: Record<string, unknown>,
): Promise<Response> {
	return fetch(`${env.PLOY_AI_URL}/chat/completions`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.PLOY_AI_TOKEN}`,
		},
		body: JSON.stringify(body),
	});
}

export async function callAiNonStreaming(params: {
	env: PloyEnv;
	userId: string;
	model: string;
	messages: ChatMessage[];
	tools: unknown[];
}): Promise<AiResponse> {
	const { env, userId, model, messages, tools } = params;
	const response = await buildAiRequest(env, {
		model,
		messages,
		tools: tools.length > 0 ? tools : undefined,
	});

	if (!response.ok) {
		const errorText = await response.text();
		// eslint-disable-next-line no-console
		console.error(TAG, "AI call failed", {
			userId,
			status: response.status,
			body: errorText.slice(0, 500),
		});
		throw new Error(`AI call failed: ${String(response.status)} ${errorText}`);
	}

	// eslint-disable-next-line no-console
	console.debug(TAG, "AI response received", {
		userId,
		status: response.status,
	});

	return (await response.json()) as AiResponse;
}

export async function parseStreamingResponse(params: {
	response: Response;
	userId: string;
	step: number;
	emitter: PartialEmitter;
}): Promise<AiResponse> {
	const { response, userId, step, emitter } = params;
	if (!response.body) {
		throw new Error("Streaming AI response was missing a body");
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let content = "";
	let finishReason: string | null = null;
	const toolCalls: ToolCall[] = [];
	let toolCallsStarted = false;
	let sawDone = false;

	async function processEvent(rawEvent: string): Promise<boolean> {
		const lines = rawEvent
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.startsWith("data:"));
		if (lines.length === 0) {
			return false;
		}

		const payload = lines
			.map((line) => line.slice("data:".length).trim())
			.join("\n");
		if (!payload) {
			return false;
		}
		if (payload === "[DONE]") {
			sawDone = true;
			return true;
		}

		let parsed: StreamingChunk;
		try {
			parsed = JSON.parse(payload) as StreamingChunk;
		} catch (error) {
			throw new Error(
				`Failed to parse streaming AI chunk: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}

		for (const choice of parsed.choices ?? []) {
			const delta = choice.delta;
			if (!delta) {
				if (choice.finish_reason !== undefined) {
					finishReason = choice.finish_reason ?? finishReason;
				}
				continue;
			}

			if (delta.content) {
				content += delta.content;
				await emitter.push(content, delta.content);
			}

			if (delta.tool_calls && delta.tool_calls.length > 0) {
				if (!toolCallsStarted && content.length > 0) {
					await emitter.push(content, "", true);
				}
				toolCallsStarted = true;
				for (const toolCallDelta of delta.tool_calls) {
					mergeToolCallDelta(toolCalls, toolCallDelta);
				}
			}

			if (choice.finish_reason !== undefined) {
				finishReason = choice.finish_reason ?? finishReason;
			}
		}

		return false;
	}

	try {
		while (true) {
			if (sawDone) {
				await reader.cancel();
				break;
			}

			const { done, value } = await reader.read();
			if (done) {
				break;
			}

			buffer += decoder.decode(value, { stream: true });
			const events = buffer.split(/\r?\n\r?\n/);
			buffer = events.pop() ?? "";

			for (const event of events) {
				if (await processEvent(event)) {
					buffer = "";
					break;
				}
			}
		}

		buffer += decoder.decode();
		if (!sawDone && buffer.trim()) {
			await processEvent(buffer);
		}
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error(TAG, "streaming AI response parsing failed", {
			userId,
			step,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}

	if (content.length > 0) {
		await emitter.push(content, "", true);
	}

	return {
		choices: [
			{
				message: {
					role: "assistant",
					content: content.length > 0 ? content : null,
					tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
				},
				finish_reason: finishReason,
			},
		],
	};
}

export function mergeToolCallDelta(
	toolCalls: ToolCall[],
	delta: ToolCallDelta,
): void {
	const existing =
		toolCalls[delta.index] ??
		({
			id: "",
			type: "function",
			function: {
				name: "",
				arguments: "",
			},
		} satisfies ToolCall);

	if (delta.id) {
		existing.id = delta.id;
	}
	if (delta.type) {
		existing.type = delta.type;
	}
	if (delta.function?.name) {
		existing.function.name += delta.function.name;
	}
	if (delta.function?.arguments) {
		existing.function.arguments += delta.function.arguments;
	}

	toolCalls[delta.index] = existing;
}

export function createPartialEmitter(params: {
	config: Required<StreamingConfig>;
	messenger: Messenger;
	hooks: AgentConfig["hooks"];
	buildHookContext: () => HookContext;
	chatId: string;
	step: number;
	key: string;
}): PartialEmitter {
	const { config, messenger, hooks, buildHookContext, chatId, step, key } =
		params;

	let transportEnabled = true;
	let lastText = "";
	let lastSentAt = 0;

	return {
		async push(text: string, delta: string, force = false): Promise<void> {
			if (text.length === 0) {
				return;
			}

			const partialText = text.slice(0, config.maxPartialLength);
			const now = Date.now();
			const charsDelta = partialText.length - lastText.length;
			const derivedDelta = partialText.startsWith(lastText)
				? partialText.slice(lastText.length)
				: partialText;
			const effectiveDelta = delta.length > 0 ? delta : derivedDelta;
			const shouldEmit =
				(force && effectiveDelta.length > 0) ||
				(partialText !== lastText &&
					(now - lastSentAt >= config.throttleMs ||
						charsDelta >= config.minCharsDelta));

			if (!shouldEmit) {
				return;
			}

			if (transportEnabled && messenger.sendPartialMessage) {
				try {
					await messenger.sendPartialMessage(chatId, {
						key,
						text: partialText,
						mode: "replace",
						format: "plain",
					});
				} catch (error) {
					transportEnabled = false;
					// eslint-disable-next-line no-console
					console.warn(TAG, "partial transport failed; disabling for run", {
						chatId,
						key,
						step,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			if (hooks?.onRunPartial) {
				const partial: RunPartial = {
					key,
					text: partialText,
					delta: effectiveDelta,
					step,
					isFinal: force,
				};
				try {
					await hooks.onRunPartial(buildHookContext(), partial);
				} catch (error) {
					// eslint-disable-next-line no-console
					console.warn(TAG, "onRunPartial hook threw", {
						chatId,
						key,
						step,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			lastText = partialText;
			lastSentAt = now;
		},
	};
}

export async function callAiWithStreaming(params: {
	env: PloyEnv;
	userId: string;
	model: string;
	messages: ChatMessage[];
	tools: unknown[];
	emitter: PartialEmitter;
	step: number;
}): Promise<AiResponse> {
	const { env, userId, model, messages, tools, emitter, step } = params;
	const response = await buildAiRequest(env, {
		model,
		messages,
		tools: tools.length > 0 ? tools : undefined,
		stream: true,
	});

	if (!response.ok) {
		const errorText = await response.text();
		if (!STREAMING_UNSUPPORTED_STATUSES.has(response.status)) {
			// eslint-disable-next-line no-console
			console.error(TAG, "streaming AI request failed", {
				userId,
				status: response.status,
				body: errorText.slice(0, 500),
			});
			throw new Error(
				`AI call failed: ${String(response.status)} ${errorText}`,
			);
		}

		// eslint-disable-next-line no-console
		console.warn(
			TAG,
			"streaming AI request failed, retrying without streaming",
			{
				userId,
				status: response.status,
				body: errorText.slice(0, 500),
			},
		);
		return await callAiNonStreaming({
			env,
			userId,
			model,
			messages,
			tools,
		});
	}

	const contentType = response.headers.get("content-type") ?? "";
	// eslint-disable-next-line no-console
	console.debug(TAG, "streaming AI response received", {
		userId,
		status: response.status,
		contentType,
	});

	if (contentType.includes("text/event-stream")) {
		return await parseStreamingResponse({
			response,
			userId,
			step,
			emitter,
		});
	}

	return (await response.json()) as AiResponse;
}

/**
 * The ploy_agent_run workflow handler.
 * This is the durable tick loop that processes a user message.
 */
export function createAgentWorkflow(config: AgentConfig) {
	return async function agentRun(
		ctx: WorkflowContext<PloyEnv, AgentRunInput>,
	): Promise<void> {
		const state = createStateManager(ctx.env.PLOY_AGENT_STATE);
		const clearRunLock = async (): Promise<void> => {
			await updateWorkspace(state, ctx.input.userId, {
				$set: clearActiveRunLock(),
			});
		};

		// eslint-disable-next-line no-console
		console.debug(TAG, "workflow agentRun started", {
			userId: ctx.input.userId,
			chatId: ctx.input.chatId,
			platform: ctx.input.platform,
		});

		// Wrap the entire workflow so onRunError fires on any unhandled failure
		try {
			await runAgentWorkflow(config, ctx);
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));
			// eslint-disable-next-line no-console
			console.error(TAG, "workflow failed with error", {
				userId: ctx.input.userId,
				error: error.message,
			});
			if (config.hooks?.onRunError) {
				const { env } = ctx;
				const { userId, chatId } = ctx.input;
				const hookState = createStateManager(env.PLOY_AGENT_STATE);
				const hookCtx: HookContext = {
					userId,
					chatId,
					env,
					state: hookState,
					execute: async () => {
						throw new Error(
							"[@meetploy/agent-sdk] ctx.execute is not available in onRunError — tool execution from error hooks is not supported.",
						);
					},
				};
				try {
					// eslint-disable-next-line no-console
					console.debug(TAG, "calling onRunError hook", { userId });
					await config.hooks.onRunError(hookCtx, error);
				} catch (hookErr) {
					// eslint-disable-next-line no-console
					console.error(
						TAG,
						"onRunError hook threw",
						hookErr instanceof Error
							? { error: hookErr.message }
							: { error: String(hookErr) },
					);
				}
			}
			try {
				await clearRunLock();
			} catch (clearErr) {
				// eslint-disable-next-line no-console
				console.error(
					TAG,
					"failed to clear active run lock after workflow error",
					clearErr instanceof Error
						? { userId: ctx.input.userId, error: clearErr.message }
						: { userId: ctx.input.userId, error: String(clearErr) },
				);
			}
			throw error;
		}
	};
}

/**
 * Core agent workflow logic — extracted so the outer wrapper can catch errors cleanly.
 */
async function runAgentWorkflow(
	config: AgentConfig,
	ctx: WorkflowContext<PloyEnv, AgentRunInput>,
): Promise<void> {
	const { input, env, step } = ctx;
	const { userId, chatId, platform, text } = input;

	const state = createStateManager(env.PLOY_AGENT_STATE);
	const maxSteps = config.maxSteps ?? 30;
	const model = config.model ?? "auto";
	const streamingConfig = getStreamingConfig(config.streaming);

	// eslint-disable-next-line no-console
	console.debug(TAG, "runAgentWorkflow starting", {
		userId,
		chatId,
		model,
		maxSteps,
		streamingEnabled: streamingConfig.enabled,
	});

	// Step 1: Load or create workspace, append user message
	const workspace = await step.run(
		"load_workspace",
		async () => {
			// eslint-disable-next-line no-console
			console.debug(TAG, "step: load_workspace", { userId });
			const ws =
				(await loadWorkspace(state, userId)) ??
				createDefaultWorkspace(userId, chatId, platform);
			ws.chatId = chatId;
			ws.platform = platform;

			ws.messages.push({ role: "user", content: text });
			// eslint-disable-next-line no-console
			console.debug(TAG, "appended user message to workspace", {
				userId,
				messageCount: ws.messages.length,
			});

			if (ws.messages.length > 50) {
				// eslint-disable-next-line no-console
				console.debug(
					TAG,
					"trimming conversation history from " +
						String(ws.messages.length) +
						" to 50 messages",
					{ userId },
				);
				ws.messages = ws.messages.slice(-50);
			}

			await saveWorkspace(state, ws);
			return ws;
		},
		{
			input: { userId, chatId, platform, text },
		},
	);

	const activeRunId = workspace.activeRunId ?? `run_${String(Date.now())}`;
	const activeRunStartedAt = workspace.activeRunStartedAt ?? Date.now();
	await step.run(
		"refresh_run_lock_initial",
		async () => {
			const lock = createActiveRunLock(
				activeRunId,
				Date.now(),
				activeRunStartedAt,
			);
			await updateWorkspace(state, userId, {
				$set: lock,
			});
		},
		{
			input: { activeRunId, activeRunStartedAt },
		},
	);

	const baseSystemPrompt = await step.run(
		"build_prompt",
		async () => {
			// eslint-disable-next-line no-console
			console.debug(TAG, "step: build_prompt", { userId });
			const base = await resolveSystemPrompt(config, userId);
			const prompt = buildRuntimeSystemPrompt(base, workspace);
			const memoryKeyCount = Object.keys(workspace.memory).length;
			// eslint-disable-next-line no-console
			console.debug(TAG, "system prompt built", {
				userId,
				basePromptLength: base.length,
				memoryKeys: memoryKeyCount,
				hasConversationSummary: workspace.conversationSummary !== null,
				totalPromptLength: prompt.length,
			});
			return base;
		},
		{
			input: {
				basePrompt:
					typeof config.systemPrompt === "string"
						? config.systemPrompt
						: "[dynamic system prompt]",
				memory: workspace.memory,
				conversationSummary: workspace.conversationSummary,
				messageCount: workspace.messages.length,
			},
		},
	);

	let currentWorkspace = workspace;

	function buildInternalCtx(): InternalToolContext {
		return {
			workspace: currentWorkspace,
			state,
			messenger: createNoopMessenger(),
			hooks: config.hooks,
			env,
			customTools: config.tools ?? [],
		};
	}

	function buildHookContext(): HookContext {
		const internalCtx = buildInternalCtx();
		return {
			userId,
			chatId: currentWorkspace.chatId,
			env,
			state,
			execute: async (name: string, args: Record<string, unknown>) => {
				const result = await executeTool(name, args, internalCtx);
				return result.output;
			},
		};
	}

	let stepCount = 0;

	while (stepCount < maxSteps) {
		stepCount++;
		await step.run(
			`refresh_run_lock_${String(stepCount)}`,
			async () => {
				const lock = createActiveRunLock(
					activeRunId,
					Date.now(),
					activeRunStartedAt,
				);
				await updateWorkspace(state, userId, {
					$set: lock,
				});
			},
			{
				input: { activeRunId, activeRunStartedAt, iteration: stepCount },
			},
		);

		// eslint-disable-next-line no-console
		console.debug(
			TAG,
			"tick loop iteration " + String(stepCount) + "/" + String(maxSteps),
			{
				userId,
				messageCount: currentWorkspace.messages.length,
			},
		);

		const features = config.features ?? {};
		const tools = buildOpenAITools(
			config,
			features,
			currentWorkspace.mcpServers,
		);
		// eslint-disable-next-line no-console
		console.debug(TAG, "built OpenAI tools", {
			userId,
			toolCount: tools.length,
			toolNames: tools.map((t) => t.function.name),
		});

		const aiResponse = await step.run(
			`ai_call_${String(stepCount)}`,
			async () => {
				currentWorkspace = await maybeCompressConversation({
					config,
					env,
					userId,
					model,
					basePrompt: baseSystemPrompt,
					workspace: currentWorkspace,
					state,
				});
				const systemPrompt = buildRuntimeSystemPrompt(
					baseSystemPrompt,
					currentWorkspace,
				);
				const messages: ChatMessage[] = [
					{ role: "system", content: systemPrompt },
					...currentWorkspace.messages,
				];
				// eslint-disable-next-line no-console
				console.debug(TAG, "sending AI request", {
					userId,
					model,
					messageCount: messages.length,
					toolCount: tools.length,
					streamingEnabled: streamingConfig.enabled,
				});

				if (!streamingConfig.enabled) {
					return await callAiNonStreaming({
						env,
						userId,
						model,
						messages,
						tools,
					});
				}

				const emitter = createPartialEmitter({
					config: streamingConfig,
					messenger: createNoopMessenger(),
					hooks: config.hooks,
					buildHookContext,
					chatId: currentWorkspace.chatId,
					step: stepCount,
					key: `${activeRunId}_step_${String(stepCount)}`,
				});

				return await callAiWithStreaming({
					env,
					userId,
					model,
					messages,
					tools,
					emitter,
					step: stepCount,
				});
			},
			{
				input: {
					model,
					streamingEnabled: streamingConfig.enabled,
					messages: currentWorkspace.messages,
					tools: tools.map((tool) => tool.function),
				},
			},
		);

		const choice = aiResponse.choices[0];
		if (!choice) {
			// eslint-disable-next-line no-console
			console.error(TAG, "AI returned no choices", { userId });
			throw new Error("No response from AI");
		}

		// eslint-disable-next-line no-console
		console.debug(TAG, "AI choice received", {
			userId,
			finishReason: choice.finish_reason,
			hasContent: choice.message.content !== null,
			contentLength: choice.message.content?.length ?? 0,
			toolCallCount: choice.message.tool_calls?.length ?? 0,
		});

		const assistantMessage: ChatMessage = {
			role: "assistant",
			content: choice.message.content,
			tool_calls: choice.message.tool_calls,
		};

		currentWorkspace.messages.push(assistantMessage);

		if (!choice.message.tool_calls || choice.message.tool_calls.length === 0) {
			// eslint-disable-next-line no-console
			console.debug(TAG, "no tool calls, finalizing response", {
				userId,
				stepCount,
			});

			await step.run(
				`save_final_${String(stepCount)}`,
				async () => {
					const clearedLock = clearActiveRunLock();
					currentWorkspace.activeRunId = clearedLock.activeRunId;
					currentWorkspace.activeRunStartedAt = clearedLock.activeRunStartedAt;
					currentWorkspace.activeRunLeaseExpiresAt =
						clearedLock.activeRunLeaseExpiresAt;
					await saveWorkspace(state, currentWorkspace);
					// eslint-disable-next-line no-console
					console.debug(TAG, "final workspace saved, activeRunId cleared", {
						userId,
					});
				},
				{
					input: {
						finalMessage: choice.message.content,
						messageCount: currentWorkspace.messages.length,
					},
				},
			);

			if (choice.message.content) {
				await step.run(
					`send_response_${String(stepCount)}`,
					async () => {
						// eslint-disable-next-line no-console
						console.debug(TAG, "storing response in state", {
							userId,
							chatId: currentWorkspace.chatId,
							responseLength: choice.message.content?.length ?? 0,
						});
						await state.set(
							`agent:response:${userId}:${currentWorkspace.chatId}`,
							choice.message.content ?? "",
						);
					},
					{
						input: {
							chatId: currentWorkspace.chatId,
							response: choice.message.content ?? "",
						},
					},
				);
			}

			if (config.hooks?.onRunComplete && choice.message.content) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "calling onRunComplete hook", { userId });
				await config.hooks.onRunComplete(
					buildHookContext(),
					choice.message.content,
				);
			}

			break;
		}

		const toolCalls: ToolCall[] = choice.message.tool_calls;
		const toolNames = toolCalls.map(
			(tc: ToolCall) => tc.function?.name ?? "unknown_tool",
		);
		// eslint-disable-next-line no-console
		console.debug(
			TAG,
			"executing " + String(toolCalls.length) + " tool call(s)",
			{
				userId,
				tools: toolNames,
			},
		);

		const toolResults = await step.run(
			`tools_${String(stepCount)}`,
			async () => {
				const results: ChatMessage[] = [];

				for (const toolCall of toolCalls) {
					let output: string;
					try {
						let parsedArgs: Record<string, unknown>;
						try {
							const rawArgs = JSON.parse(
								toolCall.function.arguments,
							) as unknown;
							if (
								rawArgs === null ||
								typeof rawArgs !== "object" ||
								Array.isArray(rawArgs)
							) {
								// eslint-disable-next-line no-console
								console.warn(
									TAG,
									"tool call arguments were not an object, using empty object",
									{
										userId,
										tool: toolCall.function.name,
										rawType: rawArgs === null ? "null" : typeof rawArgs,
									},
								);
								parsedArgs = {};
							} else {
								parsedArgs = rawArgs as Record<string, unknown>;
							}
						} catch {
							// eslint-disable-next-line no-console
							console.warn(
								TAG,
								"failed to parse tool call arguments, using empty object",
								{
									userId,
									tool: toolCall.function.name,
									rawArgs: toolCall.function.arguments.slice(0, 200),
								},
							);
							parsedArgs = {};
						}

						// eslint-disable-next-line no-console
						console.debug(TAG, "executing tool", {
							userId,
							tool: toolCall.function.name,
							toolCallId: toolCall.id,
							argKeys: Object.keys(parsedArgs),
						});

						const result = await executeTool(
							toolCall.function.name,
							parsedArgs,
							buildInternalCtx(),
						);
						output = result.output;
						currentWorkspace = result.workspace;
					} catch (error) {
						// eslint-disable-next-line no-console
						console.error(TAG, "tool execution threw unexpected error", {
							userId,
							tool: toolCall.function.name,
							error: String(error),
						});
						output = `Tool execution failed: ${String(error)}. Please analyze the error and try again.`;
					}

					// eslint-disable-next-line no-console
					console.debug(TAG, "tool execution completed", {
						userId,
						tool: toolCall.function.name,
						outputLength: output.length,
						outputPreview: output.slice(0, 200),
					});

					results.push({
						role: "tool",
						content: output,
						tool_call_id: toolCall.id,
					});
				}

				return results;
			},
			{
				input: toolCalls.map((toolCall) => ({
					id: toolCall.id,
					name: toolCall.function.name,
					arguments: toolCall.function.arguments,
				})),
			},
		);

		for (const result of toolResults) {
			currentWorkspace.messages.push(result);
		}

		await step.run(
			`save_step_${String(stepCount)}`,
			async () => {
				await saveWorkspace(state, currentWorkspace);
				// eslint-disable-next-line no-console
				console.debug(TAG, "workspace saved after step " + String(stepCount), {
					userId,
					messageCount: currentWorkspace.messages.length,
				});
			},
			{
				input: {
					messageCount: currentWorkspace.messages.length,
					lastMessages: currentWorkspace.messages.slice(-3),
				},
			},
		);
	}

	if (stepCount >= maxSteps) {
		// eslint-disable-next-line no-console
		console.warn(TAG, "agent hit max steps limit", {
			userId,
			maxSteps,
		});
	}

	await step.run(
		"check_queue",
		async () => {
			const ws = await loadWorkspace(state, userId);
			if (!ws) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "check_queue: no workspace found", { userId });
				return;
			}

			if (ws.queue.length > 0) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "found queued message(s), triggering next run", {
					userId,
					queueLength: ws.queue.length,
				});
				const queued = ws.queue[0];
				await updateWorkspace(state, userId, {
					$set: createActiveRunLock(`run_${String(Date.now())}`),
				});

				try {
					await env.PLOY_AGENT_WORKFLOW.trigger({
						userId,
						chatId: ws.chatId,
						platform: ws.platform,
						text: queued.text,
					});
					// eslint-disable-next-line no-console
					console.debug(TAG, "queued message workflow triggered", { userId });
				} catch (err) {
					// eslint-disable-next-line no-console
					console.error(TAG, "failed to trigger workflow for queued message", {
						userId,
						error: err instanceof Error ? err.message : String(err),
					});
					await updateWorkspace(state, userId, {
						$set: clearActiveRunLock(),
					});
					return;
				}

				await updateWorkspace(state, userId, {
					$pop: { queue: -1 },
				});
			} else {
				// eslint-disable-next-line no-console
				console.debug(TAG, "no queued messages, clearing activeRunId", {
					userId,
				});
				await updateWorkspace(state, userId, {
					$set: clearActiveRunLock(),
				});
			}
		},
		{
			input: {
				queueLength: currentWorkspace.queue.length,
			},
		},
	);

	// eslint-disable-next-line no-console
	console.debug(TAG, "workflow completed", { userId, totalSteps: stepCount });
}

/**
 * Creates a noop messenger for use inside workflow steps
 * where we can't actually send messages.
 */
function createNoopMessenger(): Messenger {
	return {
		sendMessage: () => Promise.resolve(),
		sendDocument: () => Promise.resolve(),
		sendTypingIndicator: () => Promise.resolve(),
	};
}
