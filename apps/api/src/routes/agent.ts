import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import OpenAI from "openai";
import { z } from "zod";

import { db, InternalUsageKind, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	createMcpTools,
	listProjectsTool,
	getProjectDetailsTool,
	listDeploymentsTool,
	getDeploymentLogsTool,
	getAnalyticsTool,
	getLiveLogsTool,
	getRequestLogsTool,
	createDeploymentTool,
} from "@meetploy/mcp";

import type { ServerTypes } from "@/vars.js";
import type {
	ChatCompletionMessageParam,
	ChatCompletionTool,
} from "openai/resources/chat/completions";

export const agent = new OpenAPIHono<ServerTypes>();

// Lazy-initialize OpenAI client to avoid errors during build/codegen
// Uses LLM Gateway as the API endpoint
let openaiClient: OpenAI | null = null;

function getOpenAI(): OpenAI {
	if (!openaiClient) {
		openaiClient = new OpenAI({
			apiKey: process.env.LLM_GATEWAY_API_KEY,
			baseURL: "https://api.llmgateway.io/v1",
		});
	}
	return openaiClient;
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

// Convert our tool definitions to OpenAI format
function toOpenAITool(tool: {
	name: string;
	description: string;
	inputSchema: z.ZodType;
}): ChatCompletionTool {
	return {
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: zodToJsonSchema(tool.inputSchema),
		},
	};
}

// Simple Zod to JSON Schema converter for our use case
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
	// Handle ZodObject
	if (schema instanceof z.ZodObject) {
		const shape = schema.shape;
		const properties: Record<string, unknown> = {};
		const required: string[] = [];

		for (const [key, value] of Object.entries(shape)) {
			const zodValue = value as z.ZodType;
			properties[key] = zodToJsonSchema(zodValue);

			// Check if required (not optional)
			if (
				!(zodValue instanceof z.ZodOptional) &&
				!(zodValue instanceof z.ZodDefault)
			) {
				required.push(key);
			}
		}

		return {
			type: "object",
			properties,
			required: required.length > 0 ? required : undefined,
		};
	}

	// Handle ZodOptional
	if (schema instanceof z.ZodOptional) {
		// Cast to any for zod v4 compatibility
		return zodToJsonSchema((schema as any).unwrap());
	}

	// Handle ZodDefault
	if (schema instanceof z.ZodDefault) {
		// Cast to any for zod v4 compatibility
		return zodToJsonSchema((schema as any)._zod.def.innerType);
	}

	// Handle ZodString
	if (schema instanceof z.ZodString) {
		const result: Record<string, unknown> = { type: "string" };
		if (schema.description) {
			result.description = schema.description;
		}
		return result;
	}

	// Handle ZodNumber
	if (schema instanceof z.ZodNumber) {
		const result: Record<string, unknown> = { type: "number" };
		if (schema.description) {
			result.description = schema.description;
		}
		return result;
	}

	// Handle ZodEnum
	if (schema instanceof z.ZodEnum) {
		const result: Record<string, unknown> = {
			type: "string",
			enum: schema.options,
		};
		if (schema.description) {
			result.description = schema.description;
		}
		return result;
	}

	// Fallback
	return { type: "string" };
}

const openAITools: ChatCompletionTool[] = [
	toOpenAITool(listProjectsTool),
	toOpenAITool(getProjectDetailsTool),
	toOpenAITool(listDeploymentsTool),
	toOpenAITool(getDeploymentLogsTool),
	toOpenAITool(getAnalyticsTool),
	toOpenAITool(getLiveLogsTool),
	toOpenAITool(getRequestLogsTool),
	toOpenAITool(createDeploymentTool),
];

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

	const orgIds = userOrgs.map((uo) => uo.organization!.id);
	if (!orgIds.includes(organizationId)) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Create MCP tools context
	const mcpTools = createMcpTools({
		userId: user.id,
		organizationIds: orgIds,
		db,
	});

	// Build conversation messages
	const messages: ChatCompletionMessageParam[] = [
		{ role: "system", content: getSystemPrompt(organizationId) },
		...conversationHistory.map((msg) => ({
			role: msg.role as "user" | "assistant",
			content: msg.content,
		})),
		{ role: "user", content: message },
	];

	const toolCallResults: Array<{
		name: string;
		arguments: Record<string, unknown>;
		result: unknown;
	}> = [];

	// Track total token usage across all LLM calls
	let totalInputTokens = 0;
	let totalOutputTokens = 0;

	try {
		let response = await getOpenAI().chat.completions.create({
			model: "gpt-5.2",
			messages,
			tools: openAITools,
			tool_choice: "auto",
		});

		// Accumulate token usage
		totalInputTokens += response.usage?.prompt_tokens ?? 0;
		totalOutputTokens += response.usage?.completion_tokens ?? 0;

		let assistantMessage = response.choices[0].message;

		// Handle tool calls in a loop
		while (
			assistantMessage.tool_calls &&
			assistantMessage.tool_calls.length > 0
		) {
			logger.info("AI agent tool calls", {
				toolCalls: assistantMessage.tool_calls.map((tc) => {
					if ("function" in tc) {
						return tc.function.name;
					}
					return "unknown";
				}),
			});

			// Add assistant message with tool calls
			// Note: content can be null when there are tool_calls, but some APIs require a string
			messages.push({
				...assistantMessage,
				content: assistantMessage.content ?? "",
			});

			// Execute each tool call
			for (const toolCall of assistantMessage.tool_calls) {
				if (!("function" in toolCall)) {
					continue;
				}

				const toolName = toolCall.function.name;
				const toolArgs = JSON.parse(toolCall.function.arguments);

				logger.info("Executing tool", { toolName, toolArgs });

				let result: unknown;
				try {
					switch (toolName) {
						case "list_projects":
							result = await mcpTools.listProjects(toolArgs);
							break;
						case "get_project_details":
							result = await mcpTools.getProjectDetails(toolArgs);
							break;
						case "list_deployments":
							result = await mcpTools.listDeployments(toolArgs);
							break;
						case "get_deployment_logs":
							result = await mcpTools.getDeploymentLogs(toolArgs);
							break;
						case "get_analytics":
							result = await mcpTools.getAnalytics(toolArgs);
							break;
						case "get_live_logs":
							result = await mcpTools.getLiveLogs(toolArgs);
							break;
						case "get_request_logs":
							result = await mcpTools.getRequestLogs(toolArgs);
							break;
						case "create_deployment":
							result = await mcpTools.createDeployment(toolArgs);
							break;
						default:
							result = { error: `Unknown tool: ${toolName}` };
					}
				} catch (error) {
					logger.error(
						"Tool execution error",
						error instanceof Error ? error : new Error(String(error)),
					);
					result = {
						error:
							error instanceof Error ? error.message : "Tool execution failed",
					};
				}

				toolCallResults.push({
					name: toolName,
					arguments: toolArgs,
					result,
				});

				// Add tool result to messages
				messages.push({
					role: "tool",
					tool_call_id: toolCall.id,
					content: JSON.stringify(result),
				});
			}

			// Get next response
			response = await getOpenAI().chat.completions.create({
				model: "gpt-5.2",
				messages,
				tools: openAITools,
				tool_choice: "auto",
			});

			// Accumulate token usage
			totalInputTokens += response.usage?.prompt_tokens ?? 0;
			totalOutputTokens += response.usage?.completion_tokens ?? 0;

			assistantMessage = response.choices[0].message;
		}

		const finalResponse =
			assistantMessage.content ||
			"I apologize, but I couldn't generate a response.";

		logger.info("AI agent response generated", {
			userId: user.id,
			organizationId,
			toolCallCount: toolCallResults.length,
			totalInputTokens,
			totalOutputTokens,
		});

		// Log AI usage for billing
		try {
			await db.insert(tables.internalUsageLog).values({
				organizationId,
				projectId: null,
				userId: user.id,
				kind: InternalUsageKind.AGENT_CHAT,
				model: "gpt-5.2",
				inputTokens: totalInputTokens,
				outputTokens: totalOutputTokens,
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

		return c.json({
			response: finalResponse,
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

	const orgIds = userOrgs.map((uo) => uo.organization!.id);
	if (!orgIds.includes(organizationId)) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	return streamSSE(c, async (stream) => {
		// Create MCP tools context
		const mcpTools = createMcpTools({
			userId: user.id,
			organizationIds: orgIds,
			db,
		});

		// Build conversation messages
		const messages: ChatCompletionMessageParam[] = [
			{ role: "system", content: getSystemPrompt(organizationId) },
			...conversationHistory.map((msg) => ({
				role: msg.role as "user" | "assistant",
				content: msg.content,
			})),
			{ role: "user", content: message },
		];

		const toolCallResults: Array<{
			name: string;
			arguments: Record<string, unknown>;
			result: unknown;
		}> = [];

		// Track total token usage across all LLM calls
		let totalInputTokens = 0;
		let totalOutputTokens = 0;
		let roundNumber = 0;

		try {
			let response = await getOpenAI().chat.completions.create({
				model: "gpt-5.2",
				messages,
				tools: openAITools,
				tool_choice: "auto",
			});

			// Accumulate token usage
			totalInputTokens += response.usage?.prompt_tokens ?? 0;
			totalOutputTokens += response.usage?.completion_tokens ?? 0;

			let assistantMessage = response.choices[0].message;

			// Handle tool calls in a loop
			while (
				assistantMessage.tool_calls &&
				assistantMessage.tool_calls.length > 0
			) {
				roundNumber++;

				logger.info("AI agent tool calls (streaming)", {
					round: roundNumber,
					toolCalls: assistantMessage.tool_calls.map((tc) => {
						if ("function" in tc) {
							return tc.function.name;
						}
						return "unknown";
					}),
				});

				// Add assistant message with tool calls
				messages.push({
					...assistantMessage,
					content: assistantMessage.content ?? "",
				});

				// Execute each tool call and stream results
				for (const toolCall of assistantMessage.tool_calls) {
					if (!("function" in toolCall)) {
						continue;
					}

					const toolName = toolCall.function.name;
					const toolArgs = JSON.parse(toolCall.function.arguments);

					logger.info("Executing tool (streaming)", { toolName, toolArgs });

					let result: unknown;
					try {
						switch (toolName) {
							case "list_projects":
								result = await mcpTools.listProjects(toolArgs);
								break;
							case "get_project_details":
								result = await mcpTools.getProjectDetails(toolArgs);
								break;
							case "list_deployments":
								result = await mcpTools.listDeployments(toolArgs);
								break;
							case "get_deployment_logs":
								result = await mcpTools.getDeploymentLogs(toolArgs);
								break;
							case "get_analytics":
								result = await mcpTools.getAnalytics(toolArgs);
								break;
							case "get_live_logs":
								result = await mcpTools.getLiveLogs(toolArgs);
								break;
							case "get_request_logs":
								result = await mcpTools.getRequestLogs(toolArgs);
								break;
							case "create_deployment":
								result = await mcpTools.createDeployment(toolArgs);
								break;
							default:
								result = { error: `Unknown tool: ${toolName}` };
						}
					} catch (error) {
						logger.error(
							"Tool execution error (streaming)",
							error instanceof Error ? error : new Error(String(error)),
						);
						result = {
							error:
								error instanceof Error
									? error.message
									: "Tool execution failed",
						};
					}

					const toolCallResult = {
						name: toolName,
						arguments: toolArgs,
						result,
						round: roundNumber,
					};

					toolCallResults.push(toolCallResult);

					// Stream the tool call result immediately
					await stream.writeSSE({
						event: "tool_call",
						data: JSON.stringify(toolCallResult),
					});

					// Add tool result to messages
					messages.push({
						role: "tool",
						tool_call_id: toolCall.id,
						content: JSON.stringify(result),
					});
				}

				// Get next response
				response = await getOpenAI().chat.completions.create({
					model: "gpt-5.2",
					messages,
					tools: openAITools,
					tool_choice: "auto",
				});

				// Accumulate token usage
				totalInputTokens += response.usage?.prompt_tokens ?? 0;
				totalOutputTokens += response.usage?.completion_tokens ?? 0;

				assistantMessage = response.choices[0].message;
			}

			const finalResponse =
				assistantMessage.content ||
				"I apologize, but I couldn't generate a response.";

			logger.info("AI agent response generated (streaming)", {
				userId: user.id,
				organizationId,
				toolCallCount: toolCallResults.length,
				totalInputTokens,
				totalOutputTokens,
			});

			// Log AI usage for billing
			try {
				await db.insert(tables.internalUsageLog).values({
					organizationId,
					projectId: null,
					userId: user.id,
					kind: InternalUsageKind.AGENT_CHAT,
					model: "gpt-5.2",
					inputTokens: totalInputTokens,
					outputTokens: totalOutputTokens,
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
				data: JSON.stringify({ response: finalResponse }),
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
