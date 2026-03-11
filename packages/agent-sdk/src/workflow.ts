import { clearActiveRunLock, createActiveRunLock } from "@/run-lock.js";
import { createStateManager } from "@/state-manager.js";
import { buildOpenAITools, executeTool } from "@/tools.js";
import {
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
	HookContext,
	Messenger,
	PloyEnv,
	ToolCall,
} from "@/types.js";
import type { WorkflowContext } from "@meetploy/types";

const TAG = "[@meetploy/agent-sdk]";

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
				const state = createStateManager(env.PLOY_AGENT_STATE);
				const hookCtx: HookContext = {
					userId,
					chatId,
					env,
					state,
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

	// eslint-disable-next-line no-console
	console.debug(TAG, "runAgentWorkflow starting", {
		userId,
		chatId,
		model,
		maxSteps,
	});

	// Step 1: Load or create workspace, append user message
	const workspace = await step.run("load_workspace", async () => {
		// eslint-disable-next-line no-console
		console.debug(TAG, "step: load_workspace", { userId });
		const ws =
			(await loadWorkspace(state, userId)) ??
			createDefaultWorkspace(userId, chatId, platform);
		ws.chatId = chatId;
		ws.platform = platform;

		// Append user message
		ws.messages.push({ role: "user", content: text });
		// eslint-disable-next-line no-console
		console.debug(TAG, "appended user message to workspace", {
			userId,
			messageCount: ws.messages.length,
		});

		// Trim conversation to last 50 messages to prevent unbounded growth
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
	});

	const activeRunId = workspace.activeRunId ?? `run_${String(Date.now())}`;
	const activeRunStartedAt = workspace.activeRunStartedAt ?? Date.now();
	await step.run("refresh_run_lock_initial", async () => {
		const lock = createActiveRunLock(
			activeRunId,
			Date.now(),
			activeRunStartedAt,
		);
		await updateWorkspace(state, userId, {
			$set: lock,
		});
	});

	// Step 2: Build system prompt with memory
	const systemPrompt = await step.run("build_prompt", async () => {
		// eslint-disable-next-line no-console
		console.debug(TAG, "step: build_prompt", { userId });
		const base = await resolveSystemPrompt(config, userId);
		const memoryBlock = buildMemoryBlock(workspace);
		const memoryKeyCount = Object.keys(workspace.memory).length;
		// eslint-disable-next-line no-console
		console.debug(TAG, "system prompt built", {
			userId,
			basePromptLength: base.length,
			memoryKeys: memoryKeyCount,
			totalPromptLength: (base + memoryBlock).length,
		});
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
		await step.run(`refresh_run_lock_${String(stepCount)}`, async () => {
			const lock = createActiveRunLock(
				activeRunId,
				Date.now(),
				activeRunStartedAt,
			);
			await updateWorkspace(state, userId, {
				$set: lock,
			});
		});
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

		// Call the AI
		const aiResponse = await step.run(
			`ai_call_${String(stepCount)}`,
			async () => {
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
				});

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
					// eslint-disable-next-line no-console
					console.error(TAG, "AI call failed", {
						userId,
						status: response.status,
						body: errorText.slice(0, 500),
					});
					throw new Error(
						`AI call failed: ${String(response.status)} ${errorText}`,
					);
				}

				// eslint-disable-next-line no-console
				console.debug(TAG, "AI response received", {
					userId,
					status: response.status,
				});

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

		// If no tool calls, we're done — this is the final response
		if (!choice.message.tool_calls || choice.message.tool_calls.length === 0) {
			// eslint-disable-next-line no-console
			console.debug(TAG, "no tool calls, finalizing response", {
				userId,
				stepCount,
			});

			await step.run(`save_final_${String(stepCount)}`, async () => {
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
			});

			// Send the response to the user
			if (choice.message.content) {
				await step.run(`send_response_${String(stepCount)}`, async () => {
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
				});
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

		// Execute tool calls
		const toolCalls = choice.message.tool_calls;
		const toolNames = toolCalls.map(
			(tc) => tc.function?.name ?? "unknown_tool",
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
		);

		// Append tool results to conversation
		for (const result of toolResults) {
			currentWorkspace.messages.push(result);
		}

		await step.run(`save_step_${String(stepCount)}`, async () => {
			await saveWorkspace(state, currentWorkspace);
			// eslint-disable-next-line no-console
			console.debug(TAG, "workspace saved after step " + String(stepCount), {
				userId,
				messageCount: currentWorkspace.messages.length,
			});
		});
	}

	if (stepCount >= maxSteps) {
		// eslint-disable-next-line no-console
		console.warn(TAG, "agent hit max steps limit", {
			userId,
			maxSteps,
		});
	}

	// Step 4: Check queue for pending messages
	await step.run("check_queue", async () => {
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
			// Persist activeRunId before triggering so concurrent messages
			// observe the lock and queue instead of starting a new run.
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
				// Trigger failed — clear the lock but keep the queued message
				await updateWorkspace(state, userId, {
					$set: clearActiveRunLock(),
				});
				return;
			}

			// Trigger succeeded — now safe to dequeue the first message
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
	});

	// eslint-disable-next-line no-console
	console.debug(TAG, "workflow completed", { userId, totalSteps: stepCount });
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
