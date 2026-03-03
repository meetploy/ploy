import { createCommands } from "@/commands.js";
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

// Maximum age of an activeRunId before we consider it stale (15 minutes).
// This provides a safety net: if onError fails or the process crashes,
// the lock auto-expires so the agent isn't permanently stuck.
const STALE_RUN_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Extract the timestamp from an activeRunId (format: "run_<timestamp>").
 * Returns null if the format is unexpected.
 */
function getRunTimestamp(activeRunId: string): number | null {
	const match = activeRunId.match(/^run_(\d+)$/);
	if (!match) {
		return null;
	}
	const ts = Number(match[1]);
	return Number.isFinite(ts) ? ts : null;
}

/**
 * Build the AgentContext that gets passed to the user's handle() function.
 */
function buildAgentContext(config: AgentConfig, env: PloyEnv): AgentContext {
	const state = createStateManager(env.STATE);
	const commands = createCommands(config, state);

	const handleMessage = async (params: HandleMessageParams): Promise<void> => {
		const { userId, chatId, platform, text, messenger } = params;

		// Load workspace to check for active run
		let workspace = await loadWorkspace(state, userId);
		if (!workspace) {
			workspace = createDefaultWorkspace(userId, chatId, platform);
			await saveWorkspace(state, workspace);
		}

		// If there's an active run, check if it's stale before queueing
		if (workspace.activeRunId) {
			const runTs = getRunTimestamp(workspace.activeRunId);
			const isStale =
				runTs !== null && Date.now() - runTs > STALE_RUN_TIMEOUT_MS;

			if (isStale) {
				// The run has been active for too long — assume the workflow
				// crashed or the onError handler failed. Clear the lock.
				// eslint-disable-next-line no-console
				console.warn(
					`[agent-sdk] Stale activeRunId detected (${workspace.activeRunId}), clearing lock for user ${userId}`,
				);
				// Fall through to process the message normally below
			} else {
				await updateWorkspace(state, userId, {
					$push: { queue: { text, timestamp: Date.now() } },
				});
				return;
			}
		}

		// Mark as active and trigger workflow
		await updateWorkspace(state, userId, {
			$set: {
				activeRunId: `run_${String(Date.now())}`,
				chatId,
				platform,
			},
		});

		// Send typing indicator
		await messenger.sendTypingIndicator(chatId);

		// Trigger the durable workflow (fire-and-forget — execution is async)
		try {
			await env.AGENT_WORKFLOW.trigger({
				userId,
				chatId,
				platform,
				text,
			} satisfies AgentRunInput);
		} catch {
			// Trigger failed — clear the lock so the agent isn't stuck.
			await updateWorkspace(state, userId, {
				$set: { activeRunId: null },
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

	return {
		async fetch(req, env, _ctx) {
			// Build agent context from env + config
			const agent = buildAgentContext(config, env);

			// Delegate to user's handler
			return await config.handle(req, env, agent);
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
				return;
			}

			const state = createStateManager(env.STATE);

			// Load workspace — need to know if it exists
			const existing = await loadWorkspace(state, payload.userId);

			if (!existing) {
				// Create a fresh workspace with the scheduled task injected
				const ws = createDefaultWorkspace(
					payload.userId,
					payload.chatId,
					payload.platform,
				);
				const text = `[Scheduled task]: ${payload.description}`;
				ws.messages.push({ role: "user", content: text });
				ws.activeRunId = `run_${String(Date.now())}`;
				await saveWorkspace(state, ws);

				await env.AGENT_WORKFLOW.trigger({
					userId: payload.userId,
					chatId: payload.chatId,
					platform: payload.platform,
					text,
				} satisfies AgentRunInput);
				return;
			}

			// Inject the scheduled task as a user message via atomic update
			const text = `[Scheduled task]: ${payload.description}`;
			await updateWorkspace(state, payload.userId, {
				$push: { messages: { role: "user", content: text } },
				$set: { activeRunId: `run_${String(Date.now())}` },
			});

			// Trigger workflow (fire-and-forget — execution is async)
			await env.AGENT_WORKFLOW.trigger({
				userId: payload.userId,
				chatId: payload.chatId,
				platform: payload.platform,
				text,
			} satisfies AgentRunInput);
		},

		// SDK owns the agent workflow
		workflows: {
			agent_run: {
				handler: workflowHandler,
				onError: async (
					_error: Error,
					ctx: WorkflowContext<PloyEnv, AgentRunInput>,
				) => {
					// Clear activeRunId so the agent isn't permanently stuck.
					// Without this, a workflow failure leaves activeRunId set
					// and all subsequent messages queue forever.
					try {
						const s = createStateManager(ctx.env.STATE);
						const ws = await loadWorkspace(s, ctx.input.userId);
						if (!ws) {
							return;
						}

						// Also drain the queue: if a message was queued while
						// this run was active, trigger a new workflow for it
						// so it doesn't sit unprocessed until the next message.
						if (ws.queue.length > 0) {
							const queued = ws.queue[0];
							await updateWorkspace(s, ctx.input.userId, {
								$set: { activeRunId: `run_${String(Date.now())}` },
								$pop: { queue: -1 },
							});

							try {
								await ctx.env.AGENT_WORKFLOW.trigger({
									userId: ctx.input.userId,
									chatId: ws.chatId,
									platform: ws.platform,
									text: queued.text,
								});
							} catch {
								// Trigger failed — clear the new lock
								await updateWorkspace(s, ctx.input.userId, {
									$set: { activeRunId: null },
								});
							}
						} else {
							await updateWorkspace(s, ctx.input.userId, {
								$set: { activeRunId: null },
							});
						}
					} catch (cleanupErr) {
						// Last-resort logging — if even state operations fail,
						// the staleness timeout in handleMessage will eventually
						// recover the agent.
						// eslint-disable-next-line no-console
						console.error(
							"[agent-sdk] Failed to clear activeRunId in onError:",
							cleanupErr,
						);
					}
				},
			},
		},
	};
}
