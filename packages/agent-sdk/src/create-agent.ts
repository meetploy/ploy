import { createCommands } from "@/commands.js";
import { createStateManager } from "@/state-manager.js";
import { createAgentWorkflow } from "@/workflow.js";
import {
	createDefaultWorkspace,
	loadWorkspace,
	saveWorkspace,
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

		// If there's an active run, queue the message
		if (workspace.activeRunId) {
			workspace.queue.push({ text, timestamp: Date.now() });
			await saveWorkspace(state, workspace);
			return;
		}

		// Mark as active and trigger workflow
		workspace.activeRunId = `run_${String(Date.now())}`;
		workspace.chatId = chatId;
		workspace.platform = platform;
		await saveWorkspace(state, workspace);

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
			// Also drain the queue: if messages were queued while activeRunId
			// was set, start a new run for the next one.
			workspace.activeRunId = null;
			await saveWorkspace(state, workspace);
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

			// Load workspace
			const workspace =
				(await loadWorkspace(state, payload.userId)) ??
				createDefaultWorkspace(
					payload.userId,
					payload.chatId,
					payload.platform,
				);

			// Inject the scheduled task as a user message
			const text = `[Scheduled task]: ${payload.description}`;
			workspace.messages.push({ role: "user", content: text });
			workspace.activeRunId = `run_${String(Date.now())}`;
			await saveWorkspace(state, workspace);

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
					const s = createStateManager(ctx.env.STATE);
					const ws = await loadWorkspace(s, ctx.input.userId);
					if (ws?.activeRunId) {
						ws.activeRunId = null;
						await saveWorkspace(s, ws);
					}
				},
			},
		},
	};
}
