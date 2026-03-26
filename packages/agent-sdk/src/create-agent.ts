import { createCommands } from "@/commands.js";
import {
	clearActiveRunLock,
	createActiveRunLock,
	hasValidActiveRunLock,
	isStaleActiveRunLock,
} from "@/run-lock.js";
import { createStateManager } from "@/state-manager.js";
import { createAgentWorkflow } from "@/workflow.js";
import {
	createDefaultWorkspace,
	loadWorkspace,
	saveWorkspace,
	updateWorkspace,
} from "@/workspace.js";

import type {
	AgentConfig,
	AgentContext,
	AgentExport,
	AgentRunInput,
	HandleMessageParams,
	PloyEnv,
} from "@/types.js";
import type { TimerEvent, WorkflowContext } from "@meetploy/types";

const TAG = "[@meetploy/agent-sdk]";

/**
 * Build the AgentContext that gets passed to the user's handle() function.
 */
function buildAgentContext(config: AgentConfig, env: PloyEnv): AgentContext {
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const commands = createCommands(config, state, env);

	const handleMessage = async (params: HandleMessageParams): Promise<void> => {
		const { userId, chatId, platform, text, messenger } = params;

		// eslint-disable-next-line no-console
		console.debug(TAG, "handleMessage called", { userId, chatId, platform });

		// Load workspace to check for active run
		let workspace = await loadWorkspace(state, userId);
		if (!workspace) {
			// eslint-disable-next-line no-console
			console.debug(TAG, "no existing workspace, creating default", { userId });
			workspace = createDefaultWorkspace(userId, chatId, platform);
			await saveWorkspace(state, workspace);
		} else {
			// eslint-disable-next-line no-console
			console.debug(TAG, "loaded existing workspace", {
				userId,
				activeRunId: workspace.activeRunId ?? "null",
				messageCount: workspace.messages.length,
				queueLength: workspace.queue.length,
			});
		}

		// If there's an active run, queue the message
		if (workspace.activeRunId) {
			if (hasValidActiveRunLock(workspace)) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "active run in progress, queueing message", {
					userId,
					activeRunId: workspace.activeRunId,
					leaseExpiresAt: workspace.activeRunLeaseExpiresAt,
				});
				await updateWorkspace(state, userId, {
					$push: { queue: { text, timestamp: Date.now() } },
				});
				return;
			}

			if (isStaleActiveRunLock(workspace)) {
				// eslint-disable-next-line no-console
				console.warn(TAG, "stale active run lock detected, releasing", {
					userId,
					activeRunId: workspace.activeRunId,
					activeRunStartedAt: workspace.activeRunStartedAt ?? "null",
					activeRunLeaseExpiresAt: workspace.activeRunLeaseExpiresAt ?? "null",
				});
			}

			await updateWorkspace(state, userId, {
				$set: clearActiveRunLock(),
			});
			workspace = {
				...workspace,
				...clearActiveRunLock(),
			};
		}

		const runId = `run_${String(Date.now())}`;
		const runLock = createActiveRunLock(runId);
		// eslint-disable-next-line no-console
		console.debug(TAG, "no active run, starting new run", { userId, runId });

		// Mark as active and trigger workflow
		await updateWorkspace(state, userId, {
			$set: {
				...runLock,
				chatId,
				platform,
			},
		});

		// Send typing indicator
		await messenger.sendTypingIndicator(chatId);

		// Trigger the durable workflow (fire-and-forget — execution is async)
		try {
			// eslint-disable-next-line no-console
			console.debug(TAG, "triggering agent workflow", { userId, chatId });
			await env.PLOY_AGENT_WORKFLOW.trigger({
				userId,
				chatId,
				platform,
				text,
			} satisfies AgentRunInput);
			// eslint-disable-next-line no-console
			console.debug(TAG, "agent workflow triggered successfully", { userId });
		} catch (err) {
			// eslint-disable-next-line no-console
			console.error(TAG, "agent workflow trigger failed, clearing lock", {
				userId,
				error: err instanceof Error ? err.message : String(err),
			});
			// Trigger failed — clear the lock so the agent isn't stuck.
			await updateWorkspace(state, userId, {
				$set: clearActiveRunLock(),
			});
		}
	};

	return {
		handleMessage,
		commands,
		state,
		env,
	};
}

/**
 * Creates a Ploy export for an AI agent.
 *
 * @example
 * ```ts
 * import { createAgent } from "@meetploy/agent-sdk";
 *
 * export default createAgent({
 *   systemPrompt: "You are a helpful assistant.",
 *   handle: myHandler,
 * });
 * ```
 */
export function createAgent(config: AgentConfig): AgentExport {
	const workflowHandler = createAgentWorkflow(config);

	// eslint-disable-next-line no-console
	console.info(TAG, "agent created", {
		model: config.model ?? "auto",
		maxSteps: config.maxSteps ?? 30,
		features: config.features ?? {},
		customTools: (config.tools ?? []).map((t) => t.name),
	});

	return {
		async fetch(req, env, _ctx) {
			// eslint-disable-next-line no-console
			console.debug(TAG, "fetch handler invoked", {
				method: req.method,
				url: req.url,
			});

			try {
				// Build agent context from env + config
				const agent = buildAgentContext(config, env);

				// Delegate to user's handler
				return await config.handle(req, env, agent);
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				const isTimeoutError =
					error.name === "TimeoutError" || error.name === "AbortError";
				// eslint-disable-next-line no-console
				console.error(TAG, "fetch handler error", {
					component: "agent-sdk/fetch",
					method: req.method,
					url: req.url,
					errorName: error.name,
					error: error.message,
				});

				// Always return a response so webhook providers don't hang/retry forever.
				return new Response(
					JSON.stringify({
						ok: false,
						error: isTimeoutError ? "timeout" : "internal_error",
						component: "agent-sdk/fetch",
					}),
					{
						status: 200,
						headers: { "content-type": "application/json" },
					},
				);
			}
		},

		// SDK owns timer/alarm handling for scheduled tasks
		async timer(event: TimerEvent, env, _ctx) {
			const payload = event.payload as {
				userId: string;
				chatId: string;
				platform: string;
				description: string;
			} | null;

			if (!payload) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "timer fired with no payload, ignoring");
				return;
			}

			// eslint-disable-next-line no-console
			console.debug(TAG, "timer fired for scheduled task", {
				userId: payload.userId,
				description: payload.description,
			});

			const state = createStateManager(env.PLOY_AGENT_STATE);
			const runId = `run_${String(Date.now())}`;
			const runLock = createActiveRunLock(runId);

			// Load workspace — need to know if it exists
			const existing = await loadWorkspace(state, payload.userId);

			if (!existing) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "no workspace for timer, creating fresh workspace", {
					userId: payload.userId,
				});
				// Create a fresh workspace with the scheduled task injected
				const ws = createDefaultWorkspace(
					payload.userId,
					payload.chatId,
					payload.platform,
				);
				const text = `[Scheduled task]: ${payload.description}`;
				ws.messages.push({ role: "user", content: text });
				ws.activeRunId = runLock.activeRunId;
				ws.activeRunStartedAt = runLock.activeRunStartedAt;
				ws.activeRunLeaseExpiresAt = runLock.activeRunLeaseExpiresAt;
				await saveWorkspace(state, ws);

				try {
					await env.PLOY_AGENT_WORKFLOW.trigger({
						userId: payload.userId,
						chatId: payload.chatId,
						platform: payload.platform,
						text,
					} satisfies AgentRunInput);
				} catch (err) {
					// eslint-disable-next-line no-console
					console.error(
						TAG,
						"timer workflow trigger failed for new workspace, clearing lock",
						{
							userId: payload.userId,
							error: err instanceof Error ? err.message : String(err),
						},
					);
					await updateWorkspace(state, payload.userId, {
						$set: clearActiveRunLock(),
					});
					throw err;
				}
				return;
			}

			// Inject the scheduled task as a user message via atomic update
			const text = `[Scheduled task]: ${payload.description}`;
			// eslint-disable-next-line no-console
			console.debug(TAG, "injecting scheduled task into existing workspace", {
				userId: payload.userId,
			});
			await updateWorkspace(state, payload.userId, {
				$push: { messages: { role: "user", content: text } },
				$set: runLock,
			});

			// Trigger workflow (fire-and-forget — execution is async)
			try {
				await env.PLOY_AGENT_WORKFLOW.trigger({
					userId: payload.userId,
					chatId: payload.chatId,
					platform: payload.platform,
					text,
				} satisfies AgentRunInput);
			} catch (err) {
				// eslint-disable-next-line no-console
				console.error(TAG, "timer workflow trigger failed, clearing lock", {
					userId: payload.userId,
					error: err instanceof Error ? err.message : String(err),
				});
				await updateWorkspace(state, payload.userId, {
					$set: clearActiveRunLock(),
				});
				throw err;
			}
		},

		// SDK owns the agent workflow
		workflows: {
			ploy_agent_run: {
				handler: workflowHandler,
				onError: async (
					error: Error,
					ctx: WorkflowContext<PloyEnv, AgentRunInput>,
				) => {
					// eslint-disable-next-line no-console
					console.error(TAG, "workflow onError fired, clearing activeRunId", {
						userId: ctx.input.userId,
						error: error.message,
					});
					// Clear activeRunId so the agent isn't permanently stuck.
					// Without this, a workflow failure leaves activeRunId set
					// and all subsequent messages queue forever.
					const s = createStateManager(ctx.env.PLOY_AGENT_STATE);
					const ws = await loadWorkspace(s, ctx.input.userId);
					if (ws?.activeRunId) {
						await updateWorkspace(s, ctx.input.userId, {
							$set: clearActiveRunLock(),
						});
					}
				},
			},
		},
	};
}
