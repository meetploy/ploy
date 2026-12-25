import { createCommands } from "@/commands.js";
import { createId } from "@/id.js";
import { submitMessage } from "@/runs.js";
import { createStateManager } from "@/state-manager.js";
import { createAgentWorkflow, cleanUpFailedRun } from "@/workflow.js";

import type {
	AgentConfig,
	AgentContext,
	AgentExport,
	AgentRunInput,
	HandleMessageParams,
	Messenger,
	PloyEnv,
} from "@/types.js";
import type {
	ExecutionContext,
	TimerEvent,
	WorkflowContext,
} from "@meetploy/types";

const TAG = "[@meetploy/agent-sdk]";

/** Only a hint for the user, so a failure is logged and never reported. */
async function showTypingIndicator(
	messenger: Messenger,
	chatId: string,
): Promise<void> {
	try {
		await messenger.sendTypingIndicator(chatId);
	} catch (err) {
		// eslint-disable-next-line no-console
		console.warn(TAG, "typing indicator failed", {
			chatId,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Build the AgentContext that gets passed to the user's handle() function.
 */
function buildAgentContext(
	config: AgentConfig,
	env: PloyEnv,
	ctx: Partial<ExecutionContext> | undefined,
): AgentContext {
	const state = createStateManager(env.PLOY_AGENT_STATE);
	const commands = createCommands(config, state, env);

	const handleMessage = async (params: HandleMessageParams): Promise<void> => {
		const { userId, chatId, platform, text, messenger } = params;

		// eslint-disable-next-line no-console
		console.debug(TAG, "handleMessage called", { userId, chatId, platform });

		const result = await submitMessage(env, userId, {
			id: createId(),
			text,
			timestamp: Date.now(),
			chatId,
			platform,
		});
		// eslint-disable-next-line no-console
		console.debug(TAG, "message queued", { userId, run: result.status });

		if (result.status === "started") {
			// The message is accepted. If this call failed or waited now, a webhook
			// sender would deliver the message again and get a second answer.
			const shown = showTypingIndicator(messenger, chatId);
			ctx?.waitUntil?.(shown);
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
		async fetch(req, env, ctx) {
			// eslint-disable-next-line no-console
			console.debug(TAG, "fetch handler invoked", {
				method: req.method,
				url: req.url,
			});

			// Build agent context from env + config
			const agent = buildAgentContext(config, env, ctx);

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
				// eslint-disable-next-line no-console
				console.debug(TAG, "timer fired with no payload, ignoring");
				return;
			}

			// eslint-disable-next-line no-console
			console.debug(TAG, "timer fired for scheduled task", {
				userId: payload.userId,
				description: payload.description,
			});

			// A timer that is delivered again has the same id and time.
			const result = await submitMessage(env, payload.userId, {
				id: `timer_${event.id}_${String(event.scheduledTime)}`,
				text: `[Scheduled task]: ${payload.description}`,
				timestamp: Date.now(),
				chatId: payload.chatId,
				platform: payload.platform,
			});
			if (result.status === "failed") {
				throw result.error;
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
					console.error(TAG, "workflow onError fired", {
						userId: ctx.input.userId,
						error: error.message,
					});
					// The workflow already cleaned up unless the state was
					// unreachable; then the run would block all later messages.
					await cleanUpFailedRun(ctx);
				},
			},
		},
	};
}
