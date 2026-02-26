import { saveWorkspace } from "@/workspace.js";

import type {
	AgentConfig,
	AgentHooks,
	FeatureFlags,
	McpServer,
	MemoryEntry,
	Messenger,
	OpenAITool,
	ScheduledTask,
	StateManager,
	ToolContext,
	ToolDefinition,
	Workspace,
} from "@/types.js";
import type { FileStorageBinding } from "@meetploy/types";

/**
 * Internal tool executor context.
 */
export interface InternalToolContext {
	workspace: Workspace;
	state: StateManager;
	messenger: Messenger;
	hooks?: AgentHooks;
	env: {
		SCHEDULER: {
			set: (id: string, time: number, opts?: unknown) => Promise<void>;
		};
	};
	files: {
		put: (
			key: string,
			value: string,
			opts?: { contentType?: string },
		) => Promise<void>;
	};
}

/**
 * Result of executing a tool.
 */
export interface ToolExecutionResult {
	output: string;
	workspace: Workspace;
}

// ── Memory tools ──

const memorySetTool: OpenAITool = {
	type: "function",
	function: {
		name: "memory_set",
		description:
			"Store a piece of information about the user for future conversations. Use this to remember preferences, names, configurations, etc.",
		parameters: {
			type: "object",
			properties: {
				key: {
					type: "string",
					description:
						"The key to store the memory under (e.g., 'name', 'language', 'timezone')",
				},
				value: { type: "string", description: "The value to remember" },
				secret: {
					type: "boolean",
					description:
						"Whether this is sensitive data that should be hidden in debug output. Default: false",
				},
			},
			required: ["key", "value"],
		},
	},
};

const memoryGetTool: OpenAITool = {
	type: "function",
	function: {
		name: "memory_get",
		description: "Retrieve a stored memory about the user.",
		parameters: {
			type: "object",
			properties: {
				key: { type: "string", description: "The key to look up" },
			},
			required: ["key"],
		},
	},
};

const memoryDeleteTool: OpenAITool = {
	type: "function",
	function: {
		name: "memory_delete",
		description: "Delete a stored memory.",
		parameters: {
			type: "object",
			properties: {
				key: { type: "string", description: "The key to delete" },
			},
			required: ["key"],
		},
	},
};

const memoryListTool: OpenAITool = {
	type: "function",
	function: {
		name: "memory_list",
		description: "List all stored memory keys for the user.",
		parameters: { type: "object", properties: {} },
	},
};

// ── Artifact tools ──

const artifactCreateTool: OpenAITool = {
	type: "function",
	function: {
		name: "artifact_create",
		description:
			"Create a file artifact and send it to the user. Use for code, documents, data exports, etc.",
		parameters: {
			type: "object",
			properties: {
				filename: { type: "string", description: "Name of the file to create" },
				content: { type: "string", description: "The file contents" },
				caption: {
					type: "string",
					description: "Optional message to send with the file",
				},
			},
			required: ["filename", "content"],
		},
	},
};

// ── Scheduling tools ──

const scheduleTaskTool: OpenAITool = {
	type: "function",
	function: {
		name: "schedule_task",
		description:
			"Schedule a task to run at a future time. The agent will be invoked with the task description at the scheduled time.",
		parameters: {
			type: "object",
			properties: {
				description: {
					type: "string",
					description: "What the agent should do when the task fires",
				},
				delayMs: {
					type: "number",
					description: "Delay in milliseconds from now",
				},
				recurring: {
					type: "boolean",
					description: "Whether this task should repeat. Default: false",
				},
				intervalMs: {
					type: "number",
					description: "Interval in ms for recurring tasks",
				},
			},
			required: ["description", "delayMs"],
		},
	},
};

// ── MCP tools ──

const mcpCallToolTool: OpenAITool = {
	type: "function",
	function: {
		name: "mcp_call_tool",
		description: "Call a tool provided by an installed MCP server.",
		parameters: {
			type: "object",
			properties: {
				serverName: { type: "string", description: "Name of the MCP server" },
				toolName: { type: "string", description: "Name of the tool to call" },
				arguments: {
					type: "object",
					description: "Arguments to pass to the tool",
				},
			},
			required: ["serverName", "toolName"],
		},
	},
};

/**
 * Builds the full list of OpenAI tools from config + features.
 */
export function buildOpenAITools(
	config: AgentConfig,
	features: FeatureFlags,
	mcpServers: McpServer[],
): OpenAITool[] {
	const tools: OpenAITool[] = [];

	if (features.memory !== false) {
		tools.push(memorySetTool, memoryGetTool, memoryDeleteTool, memoryListTool);
	}

	if (features.artifacts !== false) {
		tools.push(artifactCreateTool);
	}

	if (features.scheduling !== false) {
		tools.push(scheduleTaskTool);
	}

	if (features.mcp !== false && mcpServers.length > 0) {
		tools.push(mcpCallToolTool);
	}

	// Add custom tools from user config
	if (config.tools) {
		for (const tool of config.tools) {
			tools.push({
				type: "function",
				function: {
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				},
			});
		}
	}

	return tools;
}

/**
 * Execute a tool call and return the result string.
 */
export async function executeTool(
	toolName: string,
	args: Record<string, unknown>,
	ctx: InternalToolContext,
	customTools: ToolDefinition<any>[],
): Promise<ToolExecutionResult> {
	const { workspace } = ctx;

	switch (toolName) {
		case "memory_set": {
			const key = args.key as string;
			const value = args.value as string;
			const secret = (args.secret as boolean | undefined) ?? false;
			const entry: MemoryEntry = { value, secret, createdAt: Date.now() };
			workspace.memory[key] = entry;
			await saveWorkspace(ctx.state, workspace);
			if (ctx.hooks?.onMemorySet) {
				await ctx.hooks.onMemorySet(
					workspace.userId,
					key,
					secret,
					ctx.messenger,
					workspace.chatId,
				);
			}
			return { output: `Stored memory: ${key}`, workspace };
		}

		case "memory_get": {
			const key = args.key as string;
			if (!(key in workspace.memory)) {
				return { output: `No memory found for key: ${key}`, workspace };
			}
			return { output: workspace.memory[key].value, workspace };
		}

		case "memory_delete": {
			const key = args.key as string;
			const existed = key in workspace.memory;
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete workspace.memory[key];
			await saveWorkspace(ctx.state, workspace);
			if (existed && ctx.hooks?.onMemoryDelete) {
				await ctx.hooks.onMemoryDelete(
					workspace.userId,
					key,
					ctx.messenger,
					workspace.chatId,
				);
			}
			return {
				output: existed
					? `Deleted memory: ${key}`
					: `No memory found for key: ${key}`,
				workspace,
			};
		}

		case "memory_list": {
			const keys = Object.keys(workspace.memory);
			if (keys.length === 0) {
				return { output: "No memories stored.", workspace };
			}
			return { output: `Stored memories: ${keys.join(", ")}`, workspace };
		}

		case "artifact_create": {
			const filename = args.filename as string;
			const content = args.content as string;
			const caption = args.caption as string | undefined;
			const fileKey = `${workspace.userId}/${filename}`;
			await ctx.files.put(fileKey, content, {
				contentType: "application/octet-stream",
			});
			await ctx.messenger.sendDocument(
				workspace.chatId,
				filename,
				content,
				caption,
			);
			if (ctx.hooks?.onArtifactCreated) {
				await ctx.hooks.onArtifactCreated(
					workspace.userId,
					filename,
					content,
					ctx.messenger,
					workspace.chatId,
				);
			}
			return { output: `Created and sent artifact: ${filename}`, workspace };
		}

		case "schedule_task": {
			const description = args.description as string;
			const delayMs = args.delayMs as number;
			const recurring = (args.recurring as boolean | undefined) ?? false;
			const intervalMs = args.intervalMs as number | undefined;
			const taskId = `task_${workspace.userId}_${String(Date.now())}`;
			const scheduledTime = Date.now() + delayMs;

			const task: ScheduledTask = {
				id: taskId,
				description,
				scheduledTime,
				recurring,
				intervalMs,
			};

			await ctx.env.SCHEDULER.set(taskId, scheduledTime, {
				payload: {
					userId: workspace.userId,
					chatId: workspace.chatId,
					platform: workspace.platform,
					description,
				},
				intervalMs: recurring ? intervalMs : undefined,
			});

			if (ctx.hooks?.onTaskScheduled) {
				await ctx.hooks.onTaskScheduled(
					workspace.userId,
					task,
					ctx.messenger,
					workspace.chatId,
				);
			}
			return {
				output: `Scheduled task "${description}" for ${new Date(scheduledTime).toISOString()}`,
				workspace,
			};
		}

		case "mcp_call_tool": {
			const serverName = args.serverName as string;
			const toolNameArg = args.toolName as string;
			const toolArgs =
				(args.arguments as Record<string, unknown> | undefined) ?? {};

			const server = workspace.mcpServers.find((s) => s.name === serverName);
			if (!server) {
				return { output: `MCP server not found: ${serverName}`, workspace };
			}

			const tool = server.tools.find((t) => t.name === toolNameArg);
			if (!tool) {
				return {
					output: `Tool "${toolNameArg}" not found on server "${serverName}"`,
					workspace,
				};
			}

			const response = await fetch(`${server.url}/call`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tool: toolNameArg, arguments: toolArgs }),
			});

			if (!response.ok) {
				return {
					output: `MCP call failed: ${String(response.status)} ${response.statusText}`,
					workspace,
				};
			}

			const result = await response.text();
			return { output: result, workspace };
		}

		default: {
			// Try custom tools
			const customTool = customTools.find((t) => t.name === toolName);
			if (customTool) {
				const toolCtx: ToolContext = {
					userId: workspace.userId,
					chatId: workspace.chatId,
					state: ctx.state,
					files: ctx.files as unknown as FileStorageBinding,
					messenger: ctx.messenger,
				};
				const output = await customTool.execute(args, toolCtx);
				return { output, workspace };
			}
			return { output: `Unknown tool: ${toolName}`, workspace };
		}
	}
}

/**
 * Builds a list of all tool names for the /tools command.
 */
export function listAllToolNames(
	config: AgentConfig,
	features: FeatureFlags,
	mcpServers: McpServer[],
): string[] {
	const names: string[] = [];

	if (features.memory !== false) {
		names.push("memory_set", "memory_get", "memory_delete", "memory_list");
	}
	if (features.artifacts !== false) {
		names.push("artifact_create");
	}
	if (features.scheduling !== false) {
		names.push("schedule_task");
	}
	if (features.mcp !== false && mcpServers.length > 0) {
		names.push("mcp_call_tool");
	}

	// MCP server tools
	for (const server of mcpServers) {
		for (const tool of server.tools) {
			names.push(`${server.name}/${tool.name}`);
		}
	}

	// Custom tools
	if (config.tools) {
		for (const tool of config.tools) {
			names.push(tool.name);
		}
	}

	return names;
}
