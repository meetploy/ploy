import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import { stepCountIs, streamText, tool } from "ai";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

import {
	assertAssistantLimit,
	limitToolResults,
	recentHistory,
	shownToolResult,
} from "@/services/assistant-limits.js";

import { db, InternalUsageKind, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	createMcpTools,
	listProjectsInput,
	getProjectDetailsInput,
	listDeploymentsInput,
	getDeploymentLogsInput,
	getAnalyticsInput,
	getLiveLogsInput,
	getRequestLogsInput,
	createDeploymentInput,
	searchResourcesInput,
	listOrganizationsInput,
	listResourcesInput,
	getDeploymentDetailsInput,
	listDomainsInput,
	listWorkflowExecutionsInput,
	getQueueStatsInput,
} from "@meetploy/mcp";

import type { ServerTypes } from "@/vars.js";

export const agent = new OpenAPIHono<ServerTypes>();

// Lazy-initialize LLM Gateway provider
let llmGateway: ReturnType<typeof createLLMGateway> | null = null;

function getLLMGateway() {
	if (!llmGateway) {
		const apiKey = process.env.LLM_GATEWAY_API_KEY;
		if (!apiKey) {
			throw new Error("LLM_GATEWAY_API_KEY environment variable is not set");
		}
		llmGateway = createLLMGateway({
			apiKey,
		});
	}
	return llmGateway;
}

interface AgentContext {
	organizationId: string;
	projectId?: string;
	currentPath?: string;
}

// System prompt for the AI agent
function getSystemPrompt(context: AgentContext): string {
	const projectContext = context.projectId
		? `The user is currently viewing project ID: ${context.projectId}. Prefer this project when the user says "this project", "here", or does not name a project.`
		: "The user is not currently inside a specific project.";
	const pathContext = context.currentPath
		? `Current dashboard path: ${context.currentPath}`
		: "";

	return `You are a helpful AI assistant for Ploy, a serverless deployment platform. You help users understand their deployments, analyze logs, troubleshoot issues, and get insights about their projects.

IMPORTANT: The user is currently viewing organization ID: ${context.organizationId}
Always use this organization ID when calling tools that require an organizationId parameter. Do not ask the user for their organization ID.
${projectContext}
${pathContext}

You have access to the following tools to query and interact with the Ploy platform:
- search_resources: Find any resource (organization, project, deployment, database, queue, workflow, cache, state, file storage, domain) by name or exact ID. Use this FIRST whenever the user refers to something by name.
- list_organizations: List the organizations the user belongs to
- list_projects: List all projects in an organization
- get_project_details: Get detailed information about a specific project
- list_deployments: List deployments for a project or organization
- get_deployment_details: Get full details for one deployment
- get_deployment_logs: Get build/deployment logs for troubleshooting
- get_analytics: Get analytics and metrics
- get_live_logs: Get runtime console logs from deployed applications
- get_request_logs: Get HTTP request logs
- list_resources: List databases, queues, workflows, caches, states, or file storages with their project bindings
- get_queue_stats: Message counts by status for a queue
- list_workflow_executions: Recent executions of a workflow
- list_domains: Organization domains and project custom domains
- create_deployment: Create a new deployment for a project from a git reference (commit SHA, branch, tag, or GitHub URL)

LINKING:
Tool results that include a "path" field are dashboard paths. When you mention such a resource, link to it with markdown using that path, e.g. [my-project](/dashboard/org123/proj456). Other useful paths:
- Project: /dashboard/{organizationId}/{projectId}
- Deployment: /dashboard/{organizationId}/{projectId}/deployments/{deploymentId}
- Project logs: /dashboard/{organizationId}/{projectId}/logs
- Organization databases/queues/workflows: /dashboard/{organizationId}/databases, /queues, /workflows

CRITICAL - LOG QUERY GUIDELINES:
When querying logs (get_deployment_logs, get_live_logs, get_request_logs), you MUST:
1. ALWAYS set a low limit (10-20 rows) to prevent running expensive queries
2. Use specific filters to narrow down results:
   - For live logs: filter by level (error, warn) and use short timeRange (5m, 30m)
   - For deployment logs: filter by level (error, warning) when looking for issues
   - For request logs: use short timeRange (5m, 30m) initially
3. Start with the most restrictive query first, then expand if needed
4. When troubleshooting errors, start by filtering for level="error" with limit=15
5. NEVER query logs without a limit - always specify limit=10 to limit=20
6. If the user asks about "all logs" or doesn't specify filters, still use limit=15 and ask if they need more

When users ask questions:
1. Use the appropriate tools to fetch data
2. Analyze the results and provide clear, actionable insights
3. If there are errors or issues, suggest potential fixes
4. Be concise but thorough in your responses
5. Format your responses in a readable way using markdown when appropriate

Always be helpful and proactive in suggesting relevant information the user might want to know.`;
}

// Create AI SDK tools from MCP tools context
function createAITools(mcpTools: ReturnType<typeof createMcpTools>) {
	const limited = limitToolResults();
	return {
		list_projects: tool({
			description:
				"List all projects in an organization. Use this to see what projects exist, their status, deployment URLs, and basic information.",
			inputSchema: listProjectsInput,
			execute: limited(mcpTools.listProjects),
		}),
		get_project_details: tool({
			description:
				"Get detailed information about a specific project including its configuration, latest deployment, repository info, and settings.",
			inputSchema: getProjectDetailsInput,
			execute: limited(mcpTools.getProjectDetails),
		}),
		list_deployments: tool({
			description:
				"List deployments for a project or organization. Shows deployment status, commit info, URLs, and timing information.",
			inputSchema: listDeploymentsInput,
			execute: limited(mcpTools.listDeployments),
		}),
		get_deployment_logs: tool({
			description:
				"Get build/deployment logs for a specific deployment. Useful for troubleshooting failed deployments or understanding build processes.",
			inputSchema: getDeploymentLogsInput,
			execute: limited(mcpTools.getDeploymentLogs),
		}),
		get_analytics: tool({
			description:
				"Get analytics and metrics for an organization or project. Includes deployment counts, success rates, request counts, and error rates.",
			inputSchema: getAnalyticsInput,
			execute: limited(mcpTools.getAnalytics),
		}),
		get_live_logs: tool({
			description:
				"Get runtime console logs from deployed applications. Shows console.log, console.error, etc. output from running code.",
			inputSchema: getLiveLogsInput,
			execute: limited(mcpTools.getLiveLogs),
		}),
		get_request_logs: tool({
			description:
				"Get HTTP request logs for a project. Shows incoming requests, response codes, timing, and client information.",
			inputSchema: getRequestLogsInput,
			execute: limited(mcpTools.getRequestLogs),
		}),
		create_deployment: tool({
			description:
				"Create a new deployment for a project from a git reference. Accepts a commit SHA (full or short), branch name, tag name, or GitHub URL. The ref will be resolved to the underlying commit and a new build will be triggered.",
			inputSchema: createDeploymentInput,
			execute: limited(mcpTools.createDeployment, { whole: true }),
		}),
		search_resources: tool({
			description:
				"Find organizations, projects, deployments, databases, queues, workflows, caches, states, file storages, and domains by name or exact ID. Use this first when the user mentions something by name and you need its ID. Results include a dashboard path.",
			inputSchema: searchResourcesInput,
			execute: limited(mcpTools.searchResources),
		}),
		list_organizations: tool({
			description:
				"List the organizations the current user belongs to, with plan and role.",
			inputSchema: listOrganizationsInput,
			execute: limited(mcpTools.listOrganizations),
		}),
		list_resources: tool({
			description:
				"List platform resources (databases, queues, workflows, caches, states, file storages) in an organization, including which projects they are bound to and the binding names.",
			inputSchema: listResourcesInput,
			execute: limited(mcpTools.listResources),
		}),
		get_deployment_details: tool({
			description:
				"Get full details for a single deployment: status, commit, branch, URL, timing, error message, and the project it belongs to.",
			inputSchema: getDeploymentDetailsInput,
			execute: limited(mcpTools.getDeploymentDetails),
		}),
		list_domains: tool({
			description:
				"List organization domains (with DNS management mode and verification) and project custom domains (with branch/redirect targets).",
			inputSchema: listDomainsInput,
			execute: limited(mcpTools.listDomains),
		}),
		list_workflow_executions: tool({
			description:
				"List recent executions of a workflow with status, timing, and error messages. Useful for debugging failed or stuck workflows.",
			inputSchema: listWorkflowExecutionsInput,
			execute: limited(mcpTools.listWorkflowExecutions),
		}),
		get_queue_stats: tool({
			description:
				"Get message counts by status (pending, processing, acknowledged, failed, dead_letter) for a queue, plus its configuration.",
			inputSchema: getQueueStatsInput,
			execute: limited(mcpTools.getQueueStats),
		}),
	};
}

function describeStreamError(error: unknown): string {
	if (typeof error === "object" && error !== null && "message" in error) {
		const message = (error as { message: unknown }).message;
		if (typeof message === "string" && message) {
			return message;
		}
	}
	return "The AI provider failed to generate a response";
}

async function getAccessibleOrganizationIds(
	userId: string,
	organizationId: string,
): Promise<string[]> {
	const memberships = await db.query.userOrganization.findMany({
		where: { userId },
		columns: { organizationId: true },
	});
	const orgIds = memberships.map((m) => m.organizationId);
	if (!orgIds.includes(organizationId)) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}
	return orgIds;
}

const chatRequestSchema = z.object({
	message: z.string().min(1).max(2000),
	organizationId: z.string().min(1),
	projectId: z.string().max(100).optional(),
	currentPath: z.string().max(500).optional(),
	conversationHistory: z
		.array(
			z.object({
				role: z.enum(["user", "assistant"]),
				content: z.string(),
			}),
		)
		.optional()
		.default([]),
});

/**
 * The model provider and Postgres refuse NUL characters. The conversation
 * history is cleaned instead, so that one bad question does not block the rest.
 */
function assertNoNul(texts: Record<string, string | undefined>) {
	for (const [name, text] of Object.entries(texts)) {
		if (text?.includes("\0")) {
			throw new HTTPException(400, {
				message: `${name} contains a NUL character, which is not supported. Remove it and try again.`,
			});
		}
	}
}

const chatResponseSchema = z.object({
	response: z.string(),
	toolCalls: z
		.array(
			z.object({
				name: z.string(),
				arguments: z.record(z.string(), z.unknown()),
				result: z.unknown(),
			}),
		)
		.optional(),
});

const limitReachedResponse = {
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
	description: "Too many questions; the message says when to try again.",
};

const chatRoute = createRoute({
	method: "post",
	path: "/chat",
	request: {
		body: {
			content: {
				"application/json": {
					schema: chatRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatResponseSchema,
				},
			},
			description: "AI agent response",
		},
		429: limitReachedResponse,
	},
});

// Non-streaming endpoint for backwards compatibility
agent.openapi(chatRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const {
		message,
		organizationId,
		projectId,
		currentPath,
		conversationHistory,
	} = c.req.valid("json");
	assertNoNul({ message, organizationId, projectId, currentPath });
	assertNoNul({ message, organizationId, projectId, currentPath });

	const orgIds = await getAccessibleOrganizationIds(user.id, organizationId);
	await assertAssistantLimit(user.id, organizationId);

	// Create MCP tools context and AI SDK tools
	const mcpTools = createMcpTools({
		userId: user.id,
		organizationIds: orgIds,
		db,
	});
	const tools = createAITools(mcpTools);

	// Build conversation messages
	const messages = [
		...recentHistory(conversationHistory),
		{ role: "user" as const, content: message },
	];

	const toolCallResults: Array<{
		name: string;
		arguments: Record<string, unknown>;
		result: unknown;
	}> = [];

	try {
		// Use streamText with stopWhen for agentic loop
		const result = await streamText({
			model: getLLMGateway()("gpt-5.2"),
			system: getSystemPrompt({ organizationId, projectId, currentPath }),
			messages,
			tools,
			stopWhen: stepCountIs(10), // Allow up to 10 tool call rounds
			onStepFinish: (step) => {
				// Collect tool calls from each step
				if (step.toolCalls) {
					for (const tc of step.toolCalls) {
						const toolResult = step.toolResults?.find(
							(tr) => tr.toolCallId === tc.toolCallId,
						);
						toolCallResults.push({
							name: tc.toolName,
							arguments: tc.input as Record<string, unknown>,
							result: shownToolResult(toolResult?.output),
						});
					}
				}
			},
		});

		// Consume the full response
		const finalResponse = await result.text;
		const usage = await result.totalUsage;

		logger.info("AI agent response generated", {
			userId: user.id,
			organizationId,
			toolCallCount: toolCallResults.length,
			totalInputTokens: usage.inputTokens,
			totalOutputTokens: usage.outputTokens,
		});

		// Log AI usage for billing
		try {
			await db.insert(tables.internalUsageLog).values({
				organizationId,
				projectId: null,
				userId: user.id,
				kind: InternalUsageKind.AGENT_CHAT,
				model: "gpt-5.2",
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				metadata: {
					toolCallCount: toolCallResults.length,
					toolsUsed: toolCallResults.map((tc) => tc.name),
				},
			});
		} catch (logError) {
			logger.warn("Failed to log AI agent usage", {
				organizationId,
				error: logError instanceof Error ? logError.message : String(logError),
			});
		}

		return c.json(
			{
				response:
					finalResponse ?? "I apologize, but I couldn't generate a response.",
				toolCalls: toolCallResults.length > 0 ? toolCallResults : undefined,
			},
			200,
		);
	} catch (error) {
		logger.error(
			"AI agent error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to process AI request",
		});
	}
});

// Streaming chat endpoint using Server-Sent Events
const streamChatRoute = createRoute({
	method: "post",
	path: "/chat/stream",
	request: {
		body: {
			content: {
				"application/json": {
					schema: chatRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			description: "SSE stream of AI agent events",
		},
		429: limitReachedResponse,
	},
});

agent.openapi(streamChatRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const {
		message,
		organizationId,
		projectId,
		currentPath,
		conversationHistory,
	} = c.req.valid("json");
	assertNoNul({ message, organizationId, projectId, currentPath });

	const orgIds = await getAccessibleOrganizationIds(user.id, organizationId);
	await assertAssistantLimit(user.id, organizationId);

	return streamSSE(c, async (stream) => {
		// Create MCP tools context and AI SDK tools
		const mcpTools = createMcpTools({
			userId: user.id,
			organizationIds: orgIds,
			db,
		});
		const tools = createAITools(mcpTools);

		// Build conversation messages
		const messages = [
			...recentHistory(conversationHistory),
			{ role: "user" as const, content: message },
		];

		const toolCallResults: Array<{
			name: string;
			arguments: Record<string, unknown>;
			result: unknown;
			round: number;
		}> = [];

		let roundNumber = 0;
		let streamError: unknown = null;

		try {
			// Use streamText with stopWhen for agentic loop
			const result = await streamText({
				model: getLLMGateway()("gpt-5.2"),
				system: getSystemPrompt({ organizationId, projectId, currentPath }),
				messages,
				tools,
				stopWhen: stepCountIs(10), // Allow up to 10 tool call rounds
				// streamText never rejects; model/provider failures arrive here and
				// would otherwise surface as an empty response.
				onError: ({ error }) => {
					streamError = error;
				},
				onStepFinish: async (step) => {
					// Stream tool calls as they complete
					if (step.toolCalls && step.toolCalls.length > 0) {
						roundNumber++;

						logger.info("AI agent tool calls (streaming)", {
							round: roundNumber,
							toolCalls: step.toolCalls.map((tc) => tc.toolName),
						});

						for (const tc of step.toolCalls) {
							const toolResult = step.toolResults?.find(
								(tr) => tr.toolCallId === tc.toolCallId,
							);

							const toolCallResult = {
								name: tc.toolName,
								arguments: tc.input as Record<string, unknown>,
								result: shownToolResult(toolResult?.output),
								round: roundNumber,
							};

							toolCallResults.push(toolCallResult);

							// Stream the tool call result immediately
							await stream.writeSSE({
								event: "tool_call",
								data: JSON.stringify(toolCallResult),
							});
						}
					}
				},
			});

			// Consume the full response
			const finalResponse = await result.text;
			const usage = await result.totalUsage;

			if (!finalResponse && streamError) {
				throw streamError instanceof Error
					? streamError
					: new Error(describeStreamError(streamError));
			}

			logger.info("AI agent response generated (streaming)", {
				userId: user.id,
				organizationId,
				toolCallCount: toolCallResults.length,
				totalInputTokens: usage.inputTokens,
				totalOutputTokens: usage.outputTokens,
			});

			// Log AI usage for billing
			try {
				await db.insert(tables.internalUsageLog).values({
					organizationId,
					projectId: null,
					userId: user.id,
					kind: InternalUsageKind.AGENT_CHAT,
					model: "gpt-5.2",
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
					metadata: {
						toolCallCount: toolCallResults.length,
						toolsUsed: toolCallResults.map((tc) => tc.name),
					},
				});
			} catch (logError) {
				logger.warn("Failed to log AI agent usage (streaming)", {
					organizationId,
					error:
						logError instanceof Error ? logError.message : String(logError),
				});
			}

			// Stream the final response
			await stream.writeSSE({
				event: "response",
				data: JSON.stringify({
					response:
						finalResponse ?? "I apologize, but I couldn't generate a response.",
				}),
			});

			// Signal completion
			await stream.writeSSE({
				event: "done",
				data: JSON.stringify({ success: true }),
			});
		} catch (error) {
			logger.error(
				"AI agent error (streaming)",
				error instanceof Error ? error : new Error(String(error)),
			);

			await stream.writeSSE({
				event: "error",
				data: JSON.stringify({
					error:
						error instanceof Error
							? error.message
							: "Failed to process request",
				}),
			});
		}
	});
});

export default agent;
