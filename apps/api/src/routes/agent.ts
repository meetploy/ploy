import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import { stepCountIs, streamText, tool } from "ai";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

import { insertInternalUsageEvent } from "@meetploy/clickhouse";
import { db, InternalUsageKind } from "@meetploy/db";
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

// System prompt for the AI agent
function getSystemPrompt(organizationId: string): string {
	return `You are a helpful AI assistant for Ploy, a serverless deployment platform. You help users understand their deployments, analyze logs, troubleshoot issues, and get insights about their projects.

IMPORTANT: The user is currently viewing organization ID: ${organizationId}
Always use this organization ID when calling tools that require an organizationId parameter. Do not ask the user for their organization ID.

You have access to the following tools to query and interact with the Ploy platform:
- list_projects: List all projects in an organization
- get_project_details: Get detailed information about a specific project
- list_deployments: List deployments for a project or organization
- get_deployment_logs: Get build/deployment logs for troubleshooting
- get_analytics: Get analytics and metrics
- get_live_logs: Get runtime console logs from deployed applications
- get_request_logs: Get HTTP request logs
- create_deployment: Create a new deployment for a project from a git reference (commit SHA, branch, tag, or GitHub URL)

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
	return {
		list_projects: tool({
			description:
				"List all projects in an organization. Use this to see what projects exist, their status, deployment URLs, and basic information.",
			inputSchema: listProjectsInput,
			execute: async (args) => await mcpTools.listProjects(args),
		}),
		get_project_details: tool({
			description:
				"Get detailed information about a specific project including its configuration, latest deployment, repository info, and settings.",
			inputSchema: getProjectDetailsInput,
			execute: async (args) => await mcpTools.getProjectDetails(args),
		}),
		list_deployments: tool({
			description:
				"List deployments for a project or organization. Shows deployment status, commit info, URLs, and timing information.",
			inputSchema: listDeploymentsInput,
			execute: async (args) => await mcpTools.listDeployments(args),
		}),
		get_deployment_logs: tool({
			description:
				"Get build/deployment logs for a specific deployment. Useful for troubleshooting failed deployments or understanding build processes.",
			inputSchema: getDeploymentLogsInput,
			execute: async (args) => await mcpTools.getDeploymentLogs(args),
		}),
		get_analytics: tool({
			description:
				"Get analytics and metrics for an organization or project. Includes deployment counts, success rates, request counts, and error rates.",
			inputSchema: getAnalyticsInput,
			execute: async (args) => await mcpTools.getAnalytics(args),
		}),
		get_live_logs: tool({
			description:
				"Get runtime console logs from deployed applications. Shows console.log, console.error, etc. output from running code.",
			inputSchema: getLiveLogsInput,
			execute: async (args) => await mcpTools.getLiveLogs(args),
		}),
		get_request_logs: tool({
			description:
				"Get HTTP request logs for a project. Shows incoming requests, response codes, timing, and client information.",
			inputSchema: getRequestLogsInput,
			execute: async (args) => await mcpTools.getRequestLogs(args),
		}),
		create_deployment: tool({
			description:
				"Create a new deployment for a project from a git reference. Accepts a commit SHA (full or short), branch name, tag name, or GitHub URL. The ref will be resolved to the underlying commit and a new build will be triggered.",
			inputSchema: createDeploymentInput,
			execute: async (args) => await mcpTools.createDeployment(args),
		}),
	};
}

const chatRequestSchema = z.object({
	message: z.string().min(1).max(2000),
	organizationId: z.string().min(1),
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
	},
});

// Non-streaming endpoint for backwards compatibility
agent.openapi(chatRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { message, organizationId, conversationHistory } = c.req.valid("json");

	// Verify user has access to this organization
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);
	if (!orgIds.includes(organizationId)) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Create MCP tools context and AI SDK tools
	const mcpTools = createMcpTools({
		userId: user.id,
		organizationIds: orgIds,
		db,
	});
	const tools = createAITools(mcpTools);

	// Build conversation messages
	const messages = [
		...conversationHistory.map((msg) => ({
			role: msg.role,
			content: msg.content,
		})),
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
			system: getSystemPrompt(organizationId),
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
							result: toolResult?.output,
						});
					}
				}
			},
		});

		// Consume the full response
		const finalResponse = await result.text;
		const usage = await result.usage;

		logger.info("AI agent response generated", {
			userId: user.id,
			organizationId,
			toolCallCount: toolCallResults.length,
			totalInputTokens: usage.inputTokens,
			totalOutputTokens: usage.outputTokens,
		});

		// Log AI usage for billing
		try {
			await insertInternalUsageEvent({
				id: crypto.randomUUID(),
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
				createdAt: new Date().toISOString(),
			});
		} catch (logError) {
			logger.warn("Failed to log AI agent usage", {
				organizationId,
				error: logError instanceof Error ? logError.message : String(logError),
			});
		}

		return c.json({
			response:
				finalResponse ?? "I apologize, but I couldn't generate a response.",
			toolCalls: toolCallResults.length > 0 ? toolCallResults : undefined,
		});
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
	},
});

agent.openapi(streamChatRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { message, organizationId, conversationHistory } = c.req.valid("json");

	// Verify user has access to this organization
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);
	if (!orgIds.includes(organizationId)) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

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
			...conversationHistory.map((msg) => ({
				role: msg.role,
				content: msg.content,
			})),
			{ role: "user" as const, content: message },
		];

		const toolCallResults: Array<{
			name: string;
			arguments: Record<string, unknown>;
			result: unknown;
			round: number;
		}> = [];

		let roundNumber = 0;

		try {
			// Use streamText with stopWhen for agentic loop
			const result = await streamText({
				model: getLLMGateway()("gpt-5.2"),
				system: getSystemPrompt(organizationId),
				messages,
				tools,
				stopWhen: stepCountIs(10), // Allow up to 10 tool call rounds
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
								result: toolResult?.output,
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
			const usage = await result.usage;

			logger.info("AI agent response generated (streaming)", {
				userId: user.id,
				organizationId,
				toolCallCount: toolCallResults.length,
				totalInputTokens: usage.inputTokens,
				totalOutputTokens: usage.outputTokens,
			});

			// Log AI usage for billing
			try {
				await insertInternalUsageEvent({
					id: crypto.randomUUID(),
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
					createdAt: new Date().toISOString(),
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
