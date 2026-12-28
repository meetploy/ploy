import type {
	Ai,
	FileStorageBinding,
	Ploy,
	StateBinding,
	StateUpdateDoc,
	TimerBinding,
	WorkflowBinding,
} from "@meetploy/types";

/**
 * The environment bindings injected by Ploy when ai: true is set.
 */
export interface PloyEnv {
	/** Cloudflare-style AI binding */
	AI: Ai;
	/** AI gateway URL for OpenAI-compatible completions */
	PLOY_AI_URL: string;
	/** AI gateway auth token */
	PLOY_AI_TOKEN: string;
	/** State binding for durable key-value storage */
	PLOY_AGENT_STATE: StateBinding;
	/** File storage binding for artifacts */
	PLOY_AGENT_FILES: FileStorageBinding;
	/** Workflow binding for durable agent runs */
	PLOY_AGENT_WORKFLOW: WorkflowBinding;
	/** Timer binding for scheduled tasks */
	PLOY_AGENT_SCHEDULER: TimerBinding;
	/** User-defined environment variables */
	vars: Record<string, string>;
}

/**
 * Messenger interface for sending messages back to the user's platform.
 */
export interface Messenger {
	sendMessage: (chatId: string, text: string) => Promise<void>;
	sendDocument: (
		chatId: string,
		filename: string,
		content: string | Uint8Array,
		caption?: string,
	) => Promise<void>;
	sendTypingIndicator: (chatId: string) => Promise<void>;
	sendPartialMessage?: (
		chatId: string,
		partial: PartialMessage,
	) => Promise<void>;
}

export interface PartialMessage {
	key: string;
	text: string;
	mode?: "replace";
	format?: "plain" | "html" | "markdown";
	metadata?: Record<string, unknown>;
}

/**
 * Context passed to custom tool execute functions.
 */
export interface ToolContext {
	userId: string;
	chatId: string;
	env: PloyEnv;
	state: StateManager;
	messenger: Messenger;
}

/**
 * Definition of a custom tool available to the agent.
 *
 * Generic over TArgs so the execute function receives fully typed arguments.
 * Use `defineTool()` to get automatic type inference from the parameters schema:
 * ```ts
 * const myTool = defineTool({
 *   name: "echo",
 *   description: "Echoes input",
 *   parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
 *   async execute(args, ctx) {
 *     return args.text; // ← fully typed as string
 *   },
 * });
 * ```
 */
export interface ToolDefinition<TArgs = Record<string, unknown>> {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	execute: (args: TArgs, ctx: ToolContext) => Promise<string>;
}

// ── JSON Schema → TypeScript type inference ──

/** Mapping from JSON Schema type strings to TypeScript types. */
interface JsonTypeMap {
	string: string;
	number: number;
	integer: number;
	boolean: boolean;
	object: Record<string, unknown>;
	array: unknown[];
}

/** Infer the TypeScript type from a single JSON Schema property. */
type InferPropertyType<T> = T extends {
	type: infer U extends keyof JsonTypeMap;
}
	? JsonTypeMap[U]
	: unknown;

/** Extract required property names from a JSON Schema object. */
type RequiredKeys<T> = T extends { required: readonly (infer R)[] }
	? R extends string
		? R
		: never
	: never;

/** Simplify an intersection type for cleaner IDE tooltips. */
type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Infer TypeScript args type from a JSON Schema parameters object. */
export type InferSchemaArgs<T> = T extends {
	properties: infer P extends Record<string, unknown>;
}
	? Simplify<
			{
				[K in keyof P as K extends RequiredKeys<T>
					? K
					: never]: InferPropertyType<P[K]>;
			} & {
				[K in keyof P as K extends RequiredKeys<T>
					? never
					: K]?: InferPropertyType<P[K]>;
			}
		>
	: Record<string, unknown>;

/** Shape of a JSON Schema parameters object accepted by defineTool. */
export interface ToolParams {
	type: "object";
	properties: Record<string, { type: string }>;
	required?: readonly string[];
}

/**
 * Feature flags for built-in agent capabilities.
 */
export interface FeatureFlags {
	/** Enable memory tool — lets the agent store/recall user preferences. Default: true */
	memory?: boolean;
	/** Enable artifacts tool — lets the agent create/manage files. Default: true */
	artifacts?: boolean;
	/** Enable scheduling tool — lets the agent schedule future tasks. Default: true */
	scheduling?: boolean;
	/** Enable MCP tool management — lets the agent install/use MCP servers. Default: true */
	mcp?: boolean;
}

/**
 * A scheduled task created by the scheduling tool.
 */
export interface ScheduledTask {
	id: string;
	description: string;
	scheduledTime: number;
	recurring: boolean;
	intervalMs?: number;
}

/**
 * Context passed to all lifecycle hooks.
 */
export interface HookContext {
	userId: string;
	chatId: string;
	env: PloyEnv;
	state: StateManager;
	execute: (toolName: string, args: Record<string, unknown>) => Promise<string>;
}

export interface RunPartial {
	key: string;
	text: string;
	delta: string;
	step: number;
	isFinal: boolean;
}

/**
 * Lifecycle hooks for the agent.
 */
export interface AgentHooks {
	onMemorySet?: (
		ctx: HookContext,
		key: string,
		secret: boolean,
	) => Promise<void>;
	onMemoryDelete?: (ctx: HookContext, key: string) => Promise<void>;
	onArtifactCreated?: (
		ctx: HookContext,
		filename: string,
		content: string,
	) => Promise<void>;
	onTaskScheduled?: (ctx: HookContext, task: ScheduledTask) => Promise<void>;
	onRunPartial?: (ctx: HookContext, partial: RunPartial) => Promise<void>;
	onRunComplete?: (ctx: HookContext, response: string) => Promise<void>;
	onRunError?: (ctx: HookContext, error: Error) => Promise<void>;
}

/**
 * Parameters for handleMessage.
 */
export interface HandleMessageParams {
	userId: string;
	chatId: string;
	platform: string;
	text: string;
	messenger: Messenger;
}

/**
 * Built-in commands exposed on AgentContext.
 */
export interface AgentCommands {
	reset: (userId: string, chatId: string) => Promise<string>;
	debug: (userId: string, chatId: string) => Promise<string>;
	installMcp: (userId: string, chatId: string, url: string) => Promise<string>;
	uninstallMcp: (userId: string, name: string) => Promise<string>;
	listTools: (userId: string) => Promise<string>;
}

/**
 * State manager wrapping the raw StateBinding with JSON-aware helpers.
 */
export interface StateManager {
	get: (key: string) => Promise<string | null>;
	set: (key: string, value: string) => Promise<void>;
	delete: (key: string) => Promise<void>;
	update: (key: string, update: StateUpdateDoc) => Promise<void>;
	getJSON: <T>(key: string) => Promise<T | null>;
	setJSON: (key: string, value: unknown) => Promise<void>;
}

/**
 * The context object passed to the user's handle() function.
 */
export interface AgentContext {
	handleMessage: (params: HandleMessageParams) => Promise<void>;
	commands: AgentCommands;
	state: StateManager;
	env: PloyEnv;
}

/**
 * Configuration for createAgent().
 */
export interface AgentConfig {
	/** Model name for AI calls. SDK picks a default if omitted. */
	model?: string;
	/** System prompt for the agent. Can be a string or a function returning a string. */
	systemPrompt: string | ((userId: string) => string | Promise<string>);
	/** Optional context compression for long-running conversations. */
	contextCompression?: ContextCompressionConfig;
	/** Streaming response delivery. Disabled by default. */
	streaming?: StreamingConfig;
	/** Feature flags for built-in capabilities. All default to true. */
	features?: FeatureFlags;
	/** Custom tools available to the agent. */
	tools?: ToolDefinition<any>[];
	/** Custom request handler. */
	handle: (
		req: Request,
		env: PloyEnv,
		agent: AgentContext,
	) => Response | Promise<Response>;
	/** Lifecycle hooks. */
	hooks?: AgentHooks;
	/** Max agent loop iterations. Default: 30. */
	maxSteps?: number;
}

export interface StreamingConfig {
	enabled?: boolean;
	throttleMs?: number;
	minCharsDelta?: number;
	maxPartialLength?: number;
}

export interface ContextCompressionConfig {
	/** Enable summary-based compression. Disabled by default. */
	enabled?: boolean;
	/** Estimated max prompt budget before older history is summarized. */
	maxTokens: number;
	/** Model used for summary generation. Defaults to the main model. */
	summaryModel?: string;
	/** Number of most recent chat messages to keep verbatim. Default: 12. */
	preserveRecentMessages?: number;
	/**
	 * Optional prompt template for summarization.
	 * Supports `{summary}` and `{messages}` placeholders.
	 */
	summaryPrompt?: string;
}

/**
 * Internal representation of a tool for OpenAI function calling.
 */
export interface OpenAITool {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

/**
 * A chat message in the conversation.
 */
export interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
	tool_calls?: ToolCall[];
	tool_call_id?: string;
	name?: string;
}

/**
 * A tool call from the AI response.
 */
export interface ToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
}

/**
 * Workspace state persisted per-user in the state binding.
 */
export interface Workspace {
	userId: string;
	chatId: string;
	platform: string;
	messages: ChatMessage[];
	conversationSummary: string | null;
	memory: Record<string, MemoryEntry>;
	mcpServers: McpServer[];
	debugMode: boolean;
	activeRunId: string | null;
	activeRunStartedAt: number | null;
	activeRunLeaseExpiresAt: number | null;
	queue: QueuedMessage[];
	scheduledTasks: Record<string, ScheduledTask>;
	/**
	 * Claims on this workspace by run id, oldest first. The oldest claim whose
	 * lease is valid is the active run. Missing in records of earlier versions.
	 */
	runs?: Record<string, RunClaim>;
}

/**
 * A run's claim on a workspace.
 */
export interface RunClaim {
	startedAt: number;
	leaseExpiresAt: number;
	/** The run that started this one from the queue. */
	startedBy?: string;
	/** Workflow executions that tried to do this run. Only the first one does. */
	executions?: string[];
	/** Set once the run's message moved from the queue into the history. */
	messageId?: string;
}

/**
 * A memory entry stored by the agent.
 */
export interface MemoryEntry {
	value: string;
	secret: boolean;
	createdAt: number;
}

/**
 * An MCP server installed by the user.
 */
export interface McpServer {
	name: string;
	url: string;
	tools: McpServerTool[];
}

/**
 * A tool provided by an MCP server.
 */
export interface McpServerTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

/**
 * A queued message waiting for the current run to finish.
 */
export interface QueuedMessage {
	text: string;
	timestamp: number;
	/** Missing in messages queued by earlier versions, like the fields below. */
	id?: string;
	chatId?: string;
	platform?: string;
}

/**
 * Input to the ploy_agent_run workflow.
 */
export interface AgentRunInput {
	userId: string;
	chatId: string;
	platform: string;
	text: string;
	/** The run that was claimed for this message. Missing in earlier versions. */
	runId?: string;
}

/**
 * The return type of createAgent — a Ploy export.
 */
export type AgentExport = Ploy<PloyEnv>;
