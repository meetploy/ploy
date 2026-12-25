import { createId } from "@/id.js";
import {
	loadFailure,
	RunFailedEarlier,
	saveFailure,
	toFinalError,
	tryRepeatedly,
} from "@/run-failure.js";
import {
	abandonRun,
	beginRun,
	releaseRun,
	startNextRun,
	updateActiveRun,
} from "@/runs.js";
import { createStateManager } from "@/state-manager.js";
import { buildOpenAITools, executeTool } from "@/tools.js";
import {
	buildConversationSummaryBlock,
	buildMemoryBlock,
	loadWorkspace,
} from "@/workspace.js";

import type { RunFailure } from "@/run-failure.js";
import type { StartedRun } from "@/runs.js";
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

interface CompressedConversation {
	conversationSummary: string;
	messages: ChatMessage[];
}

/**
 * Summarize older history once the prompt is over its budget. Returns null when
 * nothing has to change.
 */
async function compressConversation(params: {
	compression: Required<ContextCompressionConfig>;
	env: PloyEnv;
	userId: string;
	model: string;
	basePrompt: string;
	workspace: Workspace;
}): Promise<CompressedConversation | null> {
	const { compression, env, userId, model, basePrompt, workspace } = params;
	const systemPrompt = buildRuntimeSystemPrompt(basePrompt, workspace);
	const estimatedTokens = estimatePromptTokens({
		systemPrompt,
		messages: workspace.messages,
	});
	if (estimatedTokens <= compression.maxTokens) {
		return null;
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
		return null;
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

	return { conversationSummary: summary, messages: recentMessages };
}

function buildAiInputs(params: {
	messages: ChatMessage[];
	tools: unknown[];
	stream?: boolean;
}): Record<string, unknown> {
	const { messages, tools, stream = false } = params;
	return {
		messages,
		tools: tools.length > 0 ? tools : undefined,
		...(stream ? { stream: true } : {}),
	};
}

export async function callAiNonStreaming(params: {
	env: PloyEnv;
	userId: string;
	model: string;
	messages: ChatMessage[];
	tools: unknown[];
}): Promise<AiResponse> {
	const { env, userId, model, messages, tools } = params;
	try {
		const response = await env.AI.run<AiResponse>(
			model,
			buildAiInputs({ messages, tools }),
		);
		// eslint-disable-next-line no-console
		console.debug(TAG, "AI response received", {
			userId,
		});
		return response;
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error(TAG, "AI call failed", {
			userId,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error instanceof Error ? error : new Error(String(error));
	}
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
	const response = await env.AI.run(
		model,
		buildAiInputs({ messages, tools, stream: true }),
		{ returnRawResponse: true },
	);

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

interface Execution {
	id: string;
	/** Whether the run took its message from the queue. */
	hasMessage: boolean;
	/** Whether only the end is left, so that no message can fail any more. */
	isDone: boolean;
}

/** What is known about each run, for closing it after it failed. */
const executions = new WeakMap<object, Execution>();

/** Release a failed run and start the next queued message. Safe to repeat. */
export async function cleanUpFailedRun(
	ctx: WorkflowContext<PloyEnv, AgentRunInput>,
): Promise<void> {
	await abandonRun(ctx.env, ctx.input, executions.get(ctx)?.id);
}

/**
 * Close a failed run: note the failure, tell `onRunError`, then release the run
 * and start the next message. A repeated call continues where the last one
 * stopped. Never throws, so the run ends with its own error.
 */
async function closeFailedRun(
	config: AgentConfig,
	ctx: WorkflowContext<PloyEnv, AgentRunInput>,
	error: Error,
): Promise<void> {
	const { env, input } = ctx;
	const execution = executions.get(ctx);
	const earlier = error instanceof RunFailedEarlier ? error.failure : null;
	const failure: RunFailure = earlier ?? {
		error: error.message,
		isReported: !config.hooks?.onRunError || (execution?.isDone ?? false),
		hasMessage: execution?.hasMessage ?? false,
	};
	const note = async () => {
		if (execution) {
			await saveFailure(env, execution.id, failure);
		}
	};

	if (!earlier) {
		await note();
	}
	if (!failure.isReported) {
		await reportError(config, ctx, earlier ? new Error(earlier.error) : error);
		failure.isReported = true;
		await note();
	}
	// The last step and a repeated release may stop in between: the run is
	// released, but the next message is not started.
	let isRepeated = earlier !== null || execution?.isDone === true;
	await tryRepeatedly("release a failed run", async () => {
		const mayBeReleased = isRepeated && failure.hasMessage;
		isRepeated = true;
		await abandonRun(env, input, execution?.id, mayBeReleased);
	});
}

async function reportError(
	config: AgentConfig,
	{ env, input }: WorkflowContext<PloyEnv, AgentRunInput>,
	error: Error,
): Promise<void> {
	const onRunError = config.hooks?.onRunError;
	if (!onRunError) {
		return;
	}
	const { userId, chatId } = input;
	const hookCtx: HookContext = {
		userId,
		chatId,
		env,
		state: createStateManager(env.PLOY_AGENT_STATE),
		execute: async () => {
			throw new Error(
				"[@meetploy/agent-sdk] ctx.execute is not available in onRunError — tool execution from error hooks is not supported.",
			);
		},
	};
	try {
		// eslint-disable-next-line no-console
		console.debug(TAG, "calling onRunError hook", { userId });
		await onRunError(hookCtx, error);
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

/**
 * The runtime stops a workflow after each step by throwing through it, and
 * replays it later. That is not a failure.
 */
function isSuspension(error: unknown): boolean {
	return error instanceof Error && error.name === "WorkflowSuspension";
}

/**
 * The ploy_agent_run workflow handler.
 * This is the durable tick loop that processes a user message.
 */
export function createAgentWorkflow(config: AgentConfig) {
	return async function agentRun(
		ctx: WorkflowContext<PloyEnv, AgentRunInput>,
	): Promise<void> {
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
			if (isSuspension(err)) {
				throw err;
			}
			const error = err instanceof Error ? err : new Error(String(err));
			// eslint-disable-next-line no-console
			console.error(TAG, "workflow failed with error", {
				userId: ctx.input.userId,
				error: error.message,
			});
			await closeFailedRun(config, ctx, error);
			throw toFinalError(error);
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

	// Tells a repeated step of this execution from a second execution.
	const execution = await step.run("create_execution_id", createId);
	const known: Execution = { id: execution, hasMessage: false, isDone: false };
	executions.set(ctx, known);
	const failure = await loadFailure(env, execution);
	if (failure) {
		throw new RunFailedEarlier(failure);
	}

	const loaded = await step.run<StartedRun | Workspace | null>(
		"load_workspace",
		async () => {
			// eslint-disable-next-line no-console
			console.debug(TAG, "step: load_workspace", { userId });
			return await beginRun(env, input, execution);
		},
		{
			input: { userId, chatId, platform, text },
		},
	);
	// A run that loaded its workspace under an earlier version stored only that.
	const run =
		loaded && "messages" in loaded
			? { runId: loaded.activeRunId ?? "run_", workspace: loaded }
			: loaded;

	if (run) {
		known.hasMessage = true;
		await answerMessage(config, ctx, run);
	}
	known.isDone = true;

	await step.run(
		"check_queue",
		async () => {
			if (run) {
				await releaseRun(state, userId, run.runId);
			}
			const next = await startNextRun(env, userId, run?.runId);
			// eslint-disable-next-line no-console
			console.debug(TAG, "check_queue", { userId, next: next.status });
		},
		{
			input: { runId: run?.runId ?? null },
		},
	);

	// eslint-disable-next-line no-console
	console.debug(TAG, "workflow completed", { userId });
}

/**
 * The tick loop of the active run: model calls and tools until the answer.
 *
 * The runtime replays the code between steps, so `messages` and
 * `conversationSummary` are rebuilt from step results only. Memory, scheduled
 * tasks and MCP servers can change meanwhile and are read again where they are
 * used. Ends early when the run is no longer active.
 */
async function answerMessage(
	config: AgentConfig,
	ctx: WorkflowContext<PloyEnv, AgentRunInput>,
	{ runId, workspace }: StartedRun,
): Promise<void> {
	const { env, step } = ctx;
	const { userId } = ctx.input;
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const maxSteps = config.maxSteps ?? 30;
	const model = config.model ?? "auto";
	const streamingConfig = getStreamingConfig(config.streaming);
	const compression = getContextCompressionConfig(config.contextCompression);

	// eslint-disable-next-line no-console
	console.debug(TAG, "answerMessage starting", {
		userId,
		runId,
		chatId: workspace.chatId,
		model,
		maxSteps,
		streamingEnabled: streamingConfig.enabled,
	});

	const baseSystemPrompt = await step.run(
		"build_prompt",
		async () => {
			// eslint-disable-next-line no-console
			console.debug(TAG, "step: build_prompt", { userId });
			return await resolveSystemPrompt(config, userId);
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

	let messages = [...workspace.messages];
	let { conversationSummary } = workspace;

	/** The stored workspace with this run's own view of the conversation. */
	async function readWorkspace(): Promise<Workspace> {
		const current = (await loadWorkspace(state, userId)) ?? workspace;
		return {
			...current,
			chatId: workspace.chatId,
			messages,
			conversationSummary,
		};
	}

	function buildInternalCtx(current: Workspace): InternalToolContext {
		return {
			workspace: current,
			state,
			messenger: createNoopMessenger(),
			hooks: config.hooks,
			env,
			customTools: config.tools ?? [],
		};
	}

	function buildHookContext(): HookContext {
		return {
			userId,
			chatId: workspace.chatId,
			env,
			state,
			execute: async (name: string, args: Record<string, unknown>) => {
				const result = await executeTool(
					name,
					args,
					buildInternalCtx(await readWorkspace()),
				);
				return result.output;
			},
		};
	}

	const features = config.features ?? {};
	const tools = buildOpenAITools(config, features, workspace.mcpServers);
	// eslint-disable-next-line no-console
	console.debug(TAG, "built OpenAI tools", {
		userId,
		toolCount: tools.length,
		toolNames: tools.map((t) => t.function.name),
	});

	for (let stepCount = 1; stepCount <= maxSteps; stepCount++) {
		const isActive = await step.run<boolean | null>(
			`refresh_run_lock_${String(stepCount)}`,
			() => updateActiveRun(state, userId, runId),
			{
				input: { activeRunId: runId, iteration: stepCount },
			},
		);
		// Earlier versions stored no result for this step and for saving.
		if (isActive === false) {
			return;
		}

		// eslint-disable-next-line no-console
		console.debug(
			TAG,
			"tick loop iteration " + String(stepCount) + "/" + String(maxSteps),
			{
				userId,
				messageCount: messages.length,
			},
		);

		if (compression) {
			const compressed = await step.run(
				`compress_${String(stepCount)}`,
				async () => {
					const result = await compressConversation({
						compression,
						env,
						userId,
						model,
						basePrompt: baseSystemPrompt,
						workspace: await readWorkspace(),
					});
					if (result) {
						await updateActiveRun(state, userId, runId, { ...result });
					}
					return result;
				},
				{ input: { messageCount: messages.length } },
			);
			if (compressed) {
				messages = [...compressed.messages];
				({ conversationSummary } = compressed);
			}
		} else if (messages.length > 50) {
			// eslint-disable-next-line no-console
			console.debug(
				TAG,
				"trimming conversation history from " +
					String(messages.length) +
					" to 50 messages",
				{ userId },
			);
			messages = messages.slice(-50);
		}

		const aiResponse = await step.run(
			`ai_call_${String(stepCount)}`,
			async () => {
				const systemPrompt = buildRuntimeSystemPrompt(
					baseSystemPrompt,
					await readWorkspace(),
				);
				const prompt: ChatMessage[] = [
					{ role: "system", content: systemPrompt },
					...messages,
				];
				// eslint-disable-next-line no-console
				console.debug(TAG, "sending AI request", {
					userId,
					model,
					messageCount: prompt.length,
					toolCount: tools.length,
					streamingEnabled: streamingConfig.enabled,
				});

				if (!streamingConfig.enabled) {
					return await callAiNonStreaming({
						env,
						userId,
						model,
						messages: prompt,
						tools,
					});
				}

				const emitter = createPartialEmitter({
					config: streamingConfig,
					messenger: createNoopMessenger(),
					hooks: config.hooks,
					buildHookContext,
					chatId: workspace.chatId,
					step: stepCount,
					key: `${runId}_step_${String(stepCount)}`,
				});

				return await callAiWithStreaming({
					env,
					userId,
					model,
					messages: prompt,
					tools,
					emitter,
					step: stepCount,
				});
			},
			{
				input: {
					model,
					streamingEnabled: streamingConfig.enabled,
					messages,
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

		messages.push({
			role: "assistant",
			content: choice.message.content,
			tool_calls: choice.message.tool_calls,
		});

		if (!choice.message.tool_calls || choice.message.tool_calls.length === 0) {
			// eslint-disable-next-line no-console
			console.debug(TAG, "no tool calls, finalizing response", {
				userId,
				stepCount,
			});

			const isSaved = await step.run<boolean | null>(
				`save_final_${String(stepCount)}`,
				() => updateActiveRun(state, userId, runId, { messages }),
				{
					input: {
						finalMessage: choice.message.content,
						messageCount: messages.length,
					},
				},
			);
			if (isSaved === false) {
				return;
			}

			const response = choice.message.content;
			if (!response) {
				return;
			}

			await step.run(
				`send_response_${String(stepCount)}`,
				async () => {
					// eslint-disable-next-line no-console
					console.debug(TAG, "storing response in state", {
						userId,
						chatId: workspace.chatId,
						responseLength: response.length,
					});
					await state.set(
						`agent:response:${userId}:${workspace.chatId}`,
						response,
					);
				},
				{
					input: { chatId: workspace.chatId, response },
				},
			);

			const onRunComplete = config.hooks?.onRunComplete;
			if (onRunComplete) {
				// A step, because code between steps runs again on every replay.
				await step.run(
					`run_complete_${String(stepCount)}`,
					async () => {
						// eslint-disable-next-line no-console
						console.debug(TAG, "calling onRunComplete hook", { userId });
						await onRunComplete(buildHookContext(), response);
					},
					{ retries: false },
				);
			}
			return;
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
			async (): Promise<ChatMessage[] | null> => {
				if (!(await updateActiveRun(state, userId, runId))) {
					return null;
				}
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
							buildInternalCtx(await readWorkspace()),
						);
						output = result.output;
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
		if (toolResults === null) {
			return;
		}
		messages.push(...toolResults);

		const isSaved = await step.run<boolean | null>(
			`save_step_${String(stepCount)}`,
			() => updateActiveRun(state, userId, runId, { messages }),
			{
				input: {
					messageCount: messages.length,
					lastMessages: messages.slice(-3),
				},
			},
		);
		if (isSaved === false) {
			return;
		}
	}

	// eslint-disable-next-line no-console
	console.warn(TAG, "agent hit max steps limit", {
		userId,
		maxSteps,
	});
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
