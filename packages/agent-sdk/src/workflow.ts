import { createStateManager } from "@/state-manager.js";
import { buildOpenAITools, executeTool } from "@/tools.js";
import {
	buildMemoryBlock,
	createDefaultWorkspace,
	loadWorkspace,
	saveWorkspace,
} from "@/workspace.js";

import type { InternalToolContext } from "@/tools.js";
import type {
	AgentConfig,
	AgentRunInput,
	ChatMessage,
	HookContext,
	Messenger,
	PloyEnv,
	ToolCall,
} from "@/types.js";
import type { WorkflowContext } from "@meetploy/types";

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

/**
 * The agent_run workflow handler.
 * This is the durable tick loop that processes a user message.
 */
export function createAgentWorkflow(config: AgentConfig) {
	return async function agentRun(
		ctx: WorkflowContext<PloyEnv, AgentRunInput>,
	): Promise<void> {
		const { env } = ctx;
		const { userId, chatId } = ctx.input;
		const state = createStateManager(env.STATE);

		// Wrap the entire workflow so onRunError fires on any unhandled failure
		try {
			await runAgentWorkflow(config, ctx);
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));

			// Clear activeRunId so the agent isn't permanently stuck.
			// Without this, a workflow failure leaves activeRunId set and
			// all subsequent messages queue forever behind the dead run.
			try {
				const ws = await loadWorkspace(state, userId);
				if (ws && ws.activeRunId) {
					ws.activeRunId = null;
					await saveWorkspace(state, ws);
				}
			} catch (cleanupErr) {
				// eslint-disable-next-line no-console
				console.error(
					"[agent-sdk] failed to clear activeRunId after workflow error:",
					cleanupErr,
				);
			}

			if (config.hooks?.onRunError) {
				const hookCtx: HookContext = {
					userId,
					chatId,
					env,
					state,
					execute: async () => {
						throw new Error(
							"[agent-sdk] ctx.execute is not available in onRunError — tool execution from error hooks is not supported.",
						);
					},
				};
				try {
					await config.hooks.onRunError(hookCtx, error);
				} catch (hookErr) {
					// eslint-disable-next-line no-console
					console.error("[agent-sdk] onRunError hook threw:", hookErr);
				}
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

	const state = createStateManager(env.STATE);
	const maxSteps = config.maxSteps ?? 30;
	const model = config.model ?? "auto";

	// Step 1: Load or create workspace, append user message
	const workspace = await step.run("load_workspace", async () => {
		const ws =
			(await loadWorkspace(state, userId)) ??
			createDefaultWorkspace(userId, chatId, platform);
		ws.chatId = chatId;
		ws.platform = platform;

		// Append user message
		ws.messages.push({ role: "user", content: text });

		// Trim conversation to last 50 messages to prevent unbounded growth
		if (ws.messages.length > 50) {
			ws.messages = ws.messages.slice(-50);
		}

		await saveWorkspace(state, ws);
		return ws;
	});

	// Step 2: Build system prompt with memory
	const systemPrompt = await step.run("build_prompt", async () => {
		const base = await resolveSystemPrompt(config, userId);
		const memoryBlock = buildMemoryBlock(workspace);
		return base + memoryBlock;
	});

	// Build a shared InternalToolContext (workspace is mutated in place)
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

	// Step 3: Tick loop — call AI, execute tools, repeat
	let stepCount = 0;

	while (stepCount < maxSteps) {
		stepCount++;

		const features = config.features ?? {};
		const tools = buildOpenAITools(
			config,
			features,
			currentWorkspace.mcpServers,
		);

		// Call the AI
		const aiResponse = await step.run(
			`ai_call_${String(stepCount)}`,
			async () => {
				const messages: ChatMessage[] = [
					{ role: "system", content: systemPrompt },
					...currentWorkspace.messages,
				];

				const response = await fetch(`${env.PLOY_AI_URL}/chat/completions`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${env.PLOY_AI_TOKEN}`,
					},
					body: JSON.stringify({
						model,
						messages,
						tools: tools.length > 0 ? tools : undefined,
					}),
				});

				if (!response.ok) {
					const errorText = await response.text();
					throw new Error(
						`AI call failed: ${String(response.status)} ${errorText}`,
					);
				}

				return (await response.json()) as {
					choices: Array<{
						message: {
							role: string;
							content: string | null;
							tool_calls?: ToolCall[];
						};
						finish_reason: string;
					}>;
				};
			},
		);

		const choice = aiResponse.choices[0] as
			| {
					message: {
						role: string;
						content: string | null;
						tool_calls?: ToolCall[];
					};
					finish_reason: string;
			  }
			| undefined;
		if (!choice) {
			throw new Error("No response from AI");
		}

		const assistantMessage: ChatMessage = {
			role: "assistant",
			content: choice.message.content,
			tool_calls: choice.message.tool_calls,
		};

		currentWorkspace.messages.push(assistantMessage);

		// If no tool calls, we're done — this is the final response
		if (!choice.message.tool_calls || choice.message.tool_calls.length === 0) {
			await step.run(`save_final_${String(stepCount)}`, async () => {
				currentWorkspace.activeRunId = null;
				await saveWorkspace(state, currentWorkspace);
			});

			// Send the response to the user
			if (choice.message.content) {
				await step.run(`send_response_${String(stepCount)}`, async () => {
					await state.set(
						`agent:response:${userId}:${currentWorkspace.chatId}`,
						choice.message.content ?? "",
					);
				});
			}

			if (config.hooks?.onRunComplete && choice.message.content) {
				await config.hooks.onRunComplete(
					buildHookContext(),
					choice.message.content,
				);
			}

			break;
		}

		// Execute tool calls
		const toolCalls = choice.message.tool_calls;
		const toolResults = await step.run(
			`tools_${String(stepCount)}`,
			async () => {
				const results: ChatMessage[] = [];

				for (const toolCall of toolCalls) {
					let parsedArgs: Record<string, unknown>;
					try {
						parsedArgs = JSON.parse(toolCall.function.arguments) as Record<
							string,
							unknown
						>;
					} catch {
						parsedArgs = {};
					}

					const { output, workspace: updatedWorkspace } = await executeTool(
						toolCall.function.name,
						parsedArgs,
						buildInternalCtx(),
					);

					currentWorkspace = updatedWorkspace;

					results.push({
						role: "tool",
						content: output,
						tool_call_id: toolCall.id,
					});
				}

				return results;
			},
		);

		// Append tool results to conversation
		for (const result of toolResults) {
			currentWorkspace.messages.push(result);
		}

		await step.run(`save_step_${String(stepCount)}`, async () => {
			await saveWorkspace(state, currentWorkspace);
		});
	}

	// Step 4: Check queue for pending messages
	await step.run("check_queue", async () => {
		const ws = await loadWorkspace(state, userId);
		if (!ws) {
			return;
		}

		if (ws.queue.length > 0) {
			const queued = ws.queue[0];
			ws.activeRunId = `run_${String(Date.now())}`;

			// Trigger the next workflow BEFORE removing from queue.
			// If trigger fails, the message stays in the queue and
			// activeRunId is cleared so the agent isn't stuck.
			try {
				await env.AGENT_WORKFLOW.trigger({
					userId,
					chatId: ws.chatId,
					platform: ws.platform,
					text: queued.text,
				});
			} catch (err) {
				ws.activeRunId = null;
				await saveWorkspace(state, ws);
				throw err;
			}

			// Trigger succeeded — now safe to dequeue the message
			ws.queue.splice(0, 1);
			await saveWorkspace(state, ws);
		} else {
			ws.activeRunId = null;
			await saveWorkspace(state, ws);
		}
	});
}

/**
 * Creates a noop messenger for use inside workflow steps
 * where we can't actually send messages (the real sending happens
 * after the workflow step completes).
 */
function createNoopMessenger(): Messenger {
	return {
		sendMessage: () => Promise.resolve(),
		sendDocument: () => Promise.resolve(),
		sendTypingIndicator: () => Promise.resolve(),
	};
}
