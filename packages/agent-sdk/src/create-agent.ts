import { createCommands } from "@/commands.js";
import { createLogger } from "@/logger.js";
import { createStateManager } from "@/state-manager.js";
import { createAgentWorkflow } from "@/workflow.js";
import {
	createDefaultWorkspace,
	loadWorkspace,
	saveWorkspace,
	updateWorkspace,
} from "@/workspace.js";

import type { Logger } from "@/logger.js";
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
function buildAgentContext(
	config: AgentConfig,
	env: PloyEnv,
	log: Logger,
): AgentContext {
	const state = createStateManager(env.STATE);
	const commands = createCommands(config, state, log);

	const handleMessage = async (params: HandleMessageParams): Promise<void> => {
		const { userId, chatId, platform, text, messenger } = params;

		log.debug("handleMessage called", { userId, chatId, platform });

		// Load workspace to check for active run
		let workspace = await loadWorkspace(state, userId);
		if (!workspace) {
			log.debug("no existing workspace, creating default", { userId });
			workspace = createDefaultWorkspace(userId, chatId, platform);
			await saveWorkspace(state, workspace);
		} else {
			log.debug("loaded existing workspace", {
				userId,
				activeRunId: workspace.activeRunId ?? "null",
				messageCount: workspace.messages.length,
				queueLength: workspace.queue.length,
			});
		}

		// If there's an active run, queue the message
		if (workspace.activeRunId) {
			log.debug("active run in progress, queueing message", {
				userId,
				activeRunId: workspace.activeRunId,
			});
			await updateWorkspace(state, userId, {
				$push: { queue: { text, timestamp: Date.now() } },
			});
			return;
		}

		const runId = `run_${String(Date.now())}`;
		log.debug("no active run, starting new run", { userId, runId });

		// Mark as active and trigger workflow
		await updateWorkspace(state, userId, {
			$set: {
				activeRunId: runId,
				chatId,
				platform,
			},
		});

		// Send typing indicator
		await messenger.sendTypingIndicator(chatId);

		// Trigger the durable workflow (fire-and-forget — execution is async)
		try {
			log.debug("triggering agent workflow", { userId, chatId });
			await env.AGENT_WORKFLOW.trigger({
				userId,
				chatId,
				platform,
				text,
			} satisfies AgentRunInput);
			log.debug("agent workflow triggered successfully", { userId });
		} catch (err) {
			log.error("agent workflow trigger failed, clearing lock", {
				userId,
				error: err instanceof Error ? err.message : String(err),
			});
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
	const log = createLogger(config.logLevel);
	const workflowHandler = createAgentWorkflow(config, log);

	log.info("agent created", {
		model: config.model ?? "auto",
		logLevel: config.logLevel ?? "warn",
		maxSteps: config.maxSteps ?? 30,
		features: config.features ?? {},
		customTools: (config.tools ?? []).map((t) => t.name),
	});

	return {
		async fetch(req, env, _ctx) {
			log.debug("fetch handler invoked", {
				method: req.method,
				url: req.url,
			});

			// Build agent context from env + config
			const agent = buildAgentContext(config, env, log);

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
				log.debug("timer fired with no payload, ignoring");
				return;
			}

			log.debug("timer fired for scheduled task", {
				userId: payload.userId,
				description: payload.description,
			});

			const state = createStateManager(env.STATE);

			// Load workspace — need to know if it exists
			const existing = await loadWorkspace(state, payload.userId);

			if (!existing) {
				log.debug("no workspace for timer, creating fresh workspace", {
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
			log.debug("injecting scheduled task into existing workspace", {
				userId: payload.userId,
			});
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
					error: Error,
					ctx: WorkflowContext<PloyEnv, AgentRunInput>,
				) => {
					log.error("workflow onError fired, clearing activeRunId", {
						userId: ctx.input.userId,
						error: error.message,
					});
					// Clear activeRunId so the agent isn't permanently stuck.
					// Without this, a workflow failure leaves activeRunId set
					// and all subsequent messages queue forever.
					const s = createStateManager(ctx.env.STATE);
					const ws = await loadWorkspace(s, ctx.input.userId);
					if (ws?.activeRunId) {
						await updateWorkspace(s, ctx.input.userId, {
							$set: { activeRunId: null },
						});
					}
				},
			},
		},
	};
}
