import { updateWorkspaceEntry } from "@/workspace.js";

import type {
	AgentConfig,
	AgentHooks,
	FeatureFlags,
	HookContext,
	McpServer,
	MemoryEntry,
	Messenger,
	OpenAITool,
	PloyEnv,
	ScheduledTask,
	StateManager,
	ToolContext,
	ToolDefinition,
	Workspace,
} from "@/types.js";

const TAG = "[@meetploy/agent-sdk]";
const MIN_VALID_DATE_MS = -8.64e15;
const MAX_VALID_DATE_MS = 8.64e15;

function isValidDateMs(value: number): boolean {
	return (
		Number.isFinite(value) &&
		value >= MIN_VALID_DATE_MS &&
		value <= MAX_VALID_DATE_MS
	);
}

/**
 * Internal tool executor context.
 */
export interface InternalToolContext {
	workspace: Workspace;
	state: StateManager;
	messenger: Messenger;
	hooks?: AgentHooks;
	env: PloyEnv;
	customTools: ToolDefinition<any>[];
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

const listScheduledTasksTool: OpenAITool = {
	type: "function",
	function: {
		name: "list_scheduled_tasks",
		description:
			"List all scheduled tasks for the current user. Returns task IDs, descriptions, and scheduled times.",
		parameters: {
			type: "object",
			properties: {},
		},
	},
};

const getScheduledTaskTool: OpenAITool = {
	type: "function",
	function: {
		name: "get_scheduled_task",
		description:
			"Get the current status and details of a scheduled task by its ID. Returns null if the task has already fired or was deleted.",
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The task ID to look up",
				},
			},
			required: ["id"],
		},
	},
};

const updateScheduledTaskTool: OpenAITool = {
	type: "function",
	function: {
		name: "update_scheduled_task",
		description:
			"Update a scheduled task: change its description, reschedule it, or modify its recurrence. Provide only the fields you want to change.",
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The task ID to update",
				},
				description: {
					type: "string",
					description:
						"New task description (what the agent should do when it fires)",
				},
				delayMs: {
					type: "number",
					description: "Reschedule to this many milliseconds from now",
				},
				intervalMs: {
					type: "number",
					description:
						"New recurring interval in ms. Omit to keep existing value",
				},
				recurring: {
					type: "boolean",
					description: "Set to false to make a recurring task one-shot",
				},
			},
			required: ["id"],
		},
	},
};

const deleteScheduledTaskTool: OpenAITool = {
	type: "function",
	function: {
		name: "delete_scheduled_task",
		description:
			"Cancel and delete a scheduled task so it will no longer fire. For recurring tasks, this stops all future executions.",
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The task ID to cancel",
				},
			},
			required: ["id"],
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
		tools.push(
			scheduleTaskTool,
			listScheduledTasksTool,
			getScheduledTaskTool,
			updateScheduledTaskTool,
			deleteScheduledTaskTool,
		);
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
): Promise<ToolExecutionResult> {
	const { workspace } = ctx;

	function buildHookContext(): HookContext {
		return {
			userId: workspace.userId,
			chatId: workspace.chatId,
			env: ctx.env,
			state: ctx.state,
			execute: async (name: string, toolArgs: Record<string, unknown>) => {
				const result = await executeTool(name, toolArgs, ctx);
				return result.output;
			},
		};
	}

	switch (toolName) {
		case "memory_set": {
			const key = args.key as string;
			const value = args.value as string;
			const secret = (args.secret as boolean | undefined) ?? false;
			// eslint-disable-next-line no-console
			console.debug(TAG, "memory_set", {
				userId: workspace.userId,
				key,
				secret,
			});
			const entry: MemoryEntry = { value, secret, createdAt: Date.now() };
			workspace.memory[key] = entry;
			await updateWorkspaceEntry(
				ctx.state,
				workspace.userId,
				"memory",
				key,
				entry,
			);
			if (ctx.hooks?.onMemorySet) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "calling onMemorySet hook", { key });
				await ctx.hooks.onMemorySet(buildHookContext(), key, secret);
			}
			return { output: `Stored memory: ${key}`, workspace };
		}

		case "memory_get": {
			const key = args.key as string;
			const found = key in workspace.memory;
			// eslint-disable-next-line no-console
			console.debug(TAG, "memory_get", {
				userId: workspace.userId,
				key,
				found,
			});
			if (!found) {
				return { output: `No memory found for key: ${key}`, workspace };
			}
			return { output: workspace.memory[key].value, workspace };
		}

		case "memory_delete": {
			const key = args.key as string;
			const existed = key in workspace.memory;
			// eslint-disable-next-line no-console
			console.debug(TAG, "memory_delete", {
				userId: workspace.userId,
				key,
				existed,
			});
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete workspace.memory[key];
			await updateWorkspaceEntry(
				ctx.state,
				workspace.userId,
				"memory",
				key,
				undefined,
			);
			if (existed && ctx.hooks?.onMemoryDelete) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "calling onMemoryDelete hook", { key });
				await ctx.hooks.onMemoryDelete(buildHookContext(), key);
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
			// eslint-disable-next-line no-console
			console.debug(TAG, "memory_list", {
				userId: workspace.userId,
				keyCount: keys.length,
			});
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
			// eslint-disable-next-line no-console
			console.debug(TAG, "artifact_create", {
				userId: workspace.userId,
				filename,
				contentLength: content.length,
			});
			await ctx.env.PLOY_AGENT_FILES.put(fileKey, content, {
				contentType: "application/octet-stream",
			});
			await ctx.messenger.sendDocument(
				workspace.chatId,
				filename,
				content,
				caption,
			);
			if (ctx.hooks?.onArtifactCreated) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "calling onArtifactCreated hook", { filename });
				await ctx.hooks.onArtifactCreated(
					buildHookContext(),
					filename,
					content,
				);
			}
			return { output: `Created and sent artifact: ${filename}`, workspace };
		}

		case "schedule_task": {
			const description = args.description as string;
			const delayMs = Number(args.delayMs);
			if (!Number.isFinite(delayMs) || delayMs < 0) {
				return {
					output: `Invalid delayMs: "${String(args.delayMs)}". Must be a non-negative number of milliseconds.`,
					workspace,
				};
			}
			const recurring = (args.recurring as boolean | undefined) ?? false;
			const intervalMs =
				args.intervalMs !== undefined ? Number(args.intervalMs) : undefined;
			if (
				intervalMs !== undefined &&
				(!Number.isFinite(intervalMs) || intervalMs <= 0)
			) {
				return {
					output: `Invalid intervalMs: "${String(args.intervalMs)}". Must be a positive number of milliseconds.`,
					workspace,
				};
			}
			const taskId = `task_${workspace.userId}_${String(Date.now())}`;
			const scheduledTime = Date.now() + delayMs;
			if (!isValidDateMs(scheduledTime)) {
				return {
					output: `Invalid delayMs: "${String(args.delayMs)}". Computed scheduled time is out of range.`,
					workspace,
				};
			}
			const scheduledTimeIso = new Date(scheduledTime).toISOString();

			// eslint-disable-next-line no-console
			console.debug(TAG, "schedule_task", {
				userId: workspace.userId,
				taskId,
				description,
				delayMs,
				recurring,
				scheduledTime: scheduledTimeIso,
			});

			const task: ScheduledTask = {
				id: taskId,
				description,
				scheduledTime,
				recurring,
				intervalMs,
			};

			await ctx.env.PLOY_AGENT_SCHEDULER.set(taskId, scheduledTime, {
				payload: {
					userId: workspace.userId,
					chatId: workspace.chatId,
					platform: workspace.platform,
					description,
				},
				intervalMs: recurring ? intervalMs : undefined,
			});

			workspace.scheduledTasks = workspace.scheduledTasks ?? {};
			workspace.scheduledTasks[taskId] = task;
			await updateWorkspaceEntry(
				ctx.state,
				workspace.userId,
				"scheduledTasks",
				taskId,
				task,
			);

			if (ctx.hooks?.onTaskScheduled) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "calling onTaskScheduled hook", { taskId });
				await ctx.hooks.onTaskScheduled(buildHookContext(), task);
			}
			return {
				output: `Scheduled task "${description}" for ${scheduledTimeIso} (id: ${taskId})`,
				workspace,
			};
		}

		case "list_scheduled_tasks": {
			const tasks = Object.values(workspace.scheduledTasks ?? {});
			// eslint-disable-next-line no-console
			console.debug(TAG, "list_scheduled_tasks", {
				userId: workspace.userId,
				taskCount: tasks.length,
			});
			if (tasks.length === 0) {
				return { output: "No scheduled tasks.", workspace };
			}
			const lines = tasks.map((t) => {
				const time = new Date(t.scheduledTime).toISOString();
				const recurrence = t.recurring
					? ` (recurring every ${String(t.intervalMs)}ms)`
					: "";
				return `- ${t.id}: "${t.description}" at ${time}${recurrence}`;
			});
			return { output: `Scheduled tasks:\n${lines.join("\n")}`, workspace };
		}

		case "get_scheduled_task": {
			const id = args.id as string;
			// eslint-disable-next-line no-console
			console.debug(TAG, "get_scheduled_task", {
				userId: workspace.userId,
				id,
			});
			const entry = await ctx.env.PLOY_AGENT_SCHEDULER.get(id);
			if (!entry) {
				return {
					output: `Task "${id}" not found (may have already fired or been deleted).`,
					workspace,
				};
			}
			const localTask = (workspace.scheduledTasks ?? {})[id];
			const taskDescription = localTask?.description ?? "(unknown)";
			const scheduledAt = new Date(entry.scheduledTime).toISOString();
			const recurrence = entry.intervalMs
				? ` (recurring every ${String(entry.intervalMs)}ms)`
				: "";
			return {
				output: `Task "${id}": "${taskDescription}" scheduled for ${scheduledAt}${recurrence}`,
				workspace,
			};
		}

		case "update_scheduled_task": {
			const id = args.id as string;
			const localTasks = workspace.scheduledTasks ?? {};
			const existing = localTasks[id];

			if (!existing) {
				return {
					output: `Task "${id}" not found. Use list_scheduled_tasks to see available tasks.`,
					workspace,
				};
			}

			const newDescription =
				args.description !== undefined
					? (args.description as string)
					: existing.description;

			const newRecurring =
				args.recurring !== undefined
					? (args.recurring as boolean)
					: existing.recurring;

			const newIntervalMs =
				args.intervalMs !== undefined
					? Number(args.intervalMs)
					: existing.intervalMs;

			if (
				newIntervalMs !== undefined &&
				(!Number.isFinite(newIntervalMs) || newIntervalMs <= 0)
			) {
				return {
					output: `Invalid intervalMs: "${String(args.intervalMs)}". Must be a positive number of milliseconds.`,
					workspace,
				};
			}

			const newScheduledTime =
				args.delayMs !== undefined
					? Date.now() + Number(args.delayMs)
					: existing.scheduledTime;

			if (
				args.delayMs !== undefined &&
				(!Number.isFinite(newScheduledTime) || newScheduledTime < 0)
			) {
				return {
					output: `Invalid delayMs: "${String(args.delayMs)}". Must be a non-negative number of milliseconds.`,
					workspace,
				};
			}
			if (!isValidDateMs(newScheduledTime)) {
				return {
					output: `Invalid delayMs: "${String(args.delayMs)}". Computed scheduled time is out of range.`,
					workspace,
				};
			}
			const newScheduledTimeIso = new Date(newScheduledTime).toISOString();

			// eslint-disable-next-line no-console
			console.debug(TAG, "update_scheduled_task", {
				userId: workspace.userId,
				id,
				newDescription,
				newScheduledTime: newScheduledTimeIso,
				newRecurring,
				newIntervalMs,
			});

			const updatedTask: ScheduledTask = {
				id,
				description: newDescription,
				scheduledTime: newScheduledTime,
				recurring: newRecurring,
				intervalMs: newIntervalMs,
			};

			await ctx.env.PLOY_AGENT_SCHEDULER.set(id, newScheduledTime, {
				payload: {
					userId: workspace.userId,
					chatId: workspace.chatId,
					platform: workspace.platform,
					description: newDescription,
				},
				intervalMs: newRecurring ? newIntervalMs : undefined,
			});

			workspace.scheduledTasks[id] = updatedTask;
			await updateWorkspaceEntry(
				ctx.state,
				workspace.userId,
				"scheduledTasks",
				id,
				updatedTask,
			);

			return {
				output: `Updated task "${id}": "${newDescription}" rescheduled for ${newScheduledTimeIso}`,
				workspace,
			};
		}

		case "delete_scheduled_task": {
			const id = args.id as string;
			const localTasks = workspace.scheduledTasks ?? {};
			const existed = id in localTasks;

			// eslint-disable-next-line no-console
			console.debug(TAG, "delete_scheduled_task", {
				userId: workspace.userId,
				id,
				existed,
			});

			await ctx.env.PLOY_AGENT_SCHEDULER.delete(id);

			if (existed) {
				// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
				delete workspace.scheduledTasks[id];
				await updateWorkspaceEntry(
					ctx.state,
					workspace.userId,
					"scheduledTasks",
					id,
					undefined,
				);
			}

			return {
				output: existed
					? `Deleted scheduled task "${id}".`
					: `Task "${id}" was not found locally but delete was sent to the scheduler.`,
				workspace,
			};
		}

		case "mcp_call_tool": {
			const serverName = args.serverName as string;
			const toolNameArg = args.toolName as string;
			const toolArgs =
				(args.arguments as Record<string, unknown> | undefined) ?? {};

			// eslint-disable-next-line no-console
			console.debug(TAG, "mcp_call_tool", {
				userId: workspace.userId,
				serverName,
				toolName: toolNameArg,
			});

			const server = workspace.mcpServers.find((s) => s.name === serverName);
			if (!server) {
				// eslint-disable-next-line no-console
				console.warn(TAG, "MCP server not found", { serverName });
				return { output: `MCP server not found: ${serverName}`, workspace };
			}

			const tool = server.tools.find((t) => t.name === toolNameArg);
			if (!tool) {
				// eslint-disable-next-line no-console
				console.warn(TAG, "MCP tool not found", {
					serverName,
					toolName: toolNameArg,
				});
				return {
					output: `Tool "${toolNameArg}" not found on server "${serverName}"`,
					workspace,
				};
			}

			// eslint-disable-next-line no-console
			console.debug(TAG, "calling MCP server", {
				url: server.url,
				tool: toolNameArg,
			});
			const response = await fetch(`${server.url}/call`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tool: toolNameArg, arguments: toolArgs }),
			});

			if (!response.ok) {
				// eslint-disable-next-line no-console
				console.warn(TAG, "MCP call failed", {
					serverName,
					toolName: toolNameArg,
					status: response.status,
				});
				return {
					output: `MCP call failed: ${String(response.status)} ${response.statusText}`,
					workspace,
				};
			}

			const result = await response.text();
			// eslint-disable-next-line no-console
			console.debug(TAG, "MCP call succeeded", {
				serverName,
				toolName: toolNameArg,
				resultLength: result.length,
			});
			return { output: result, workspace };
		}

		default: {
			// Try custom tools
			const customTool = ctx.customTools.find((t) => t.name === toolName);
			if (customTool) {
				// eslint-disable-next-line no-console
				console.debug(TAG, "executing custom tool", {
					userId: workspace.userId,
					tool: toolName,
				});
				const toolCtx: ToolContext = {
					userId: workspace.userId,
					chatId: workspace.chatId,
					env: ctx.env,
					state: ctx.state,
					messenger: ctx.messenger,
				};
				const output = await customTool.execute(args, toolCtx);
				// eslint-disable-next-line no-console
				console.debug(TAG, "custom tool completed", {
					tool: toolName,
					outputLength: output.length,
				});
				return { output, workspace };
			}
			// eslint-disable-next-line no-console
			console.warn(TAG, "unknown tool requested", { toolName });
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
		names.push(
			"schedule_task",
			"list_scheduled_tasks",
			"get_scheduled_task",
			"update_scheduled_task",
			"delete_scheduled_task",
		);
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
