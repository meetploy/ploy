import { z } from "zod";

// Tool input schemas
export const listProjectsInput = z.object({
	organizationId: z
		.string()
		.describe("The organization ID to list projects for"),
	status: z
		.enum(["active", "inactive", "deleted"])
		.optional()
		.describe("Filter by project status"),
	limit: z
		.number()
		.optional()
		.default(20)
		.describe("Maximum number of projects to return"),
});

export const getProjectDetailsInput = z.object({
	projectId: z.string().describe("The project ID to get details for"),
});

export const listDeploymentsInput = z.object({
	projectId: z.string().optional().describe("Filter by project ID"),
	organizationId: z.string().optional().describe("Filter by organization ID"),
	status: z
		.enum([
			"pending",
			"syncing",
			"building",
			"uploading",
			"success",
			"failure",
			"timeout",
		])
		.optional()
		.describe("Filter by deployment status"),
	branch: z.string().optional().describe("Filter by branch name"),
	limit: z
		.number()
		.optional()
		.default(20)
		.describe("Maximum number of deployments to return"),
});

export const getDeploymentLogsInput = z.object({
	deploymentId: z.string().describe("The deployment ID to get logs for"),
	level: z
		.enum(["info", "error", "warning"])
		.optional()
		.describe("Filter by log level"),
	limit: z
		.number()
		.optional()
		.default(20)
		.describe(
			"Maximum number of logs to return (keep low to avoid expensive queries)",
		),
});

export const getAnalyticsInput = z.object({
	organizationId: z
		.string()
		.describe("The organization ID to get analytics for"),
	projectId: z.string().optional().describe("Filter by specific project"),
	timeRange: z
		.enum(["1h", "4h", "12h", "24h", "7d", "30d"])
		.optional()
		.default("24h")
		.describe("Time range for analytics"),
});

export const getLiveLogsInput = z.object({
	projectId: z.string().describe("The project ID to get live logs for"),
	deploymentId: z.string().optional().describe("Filter by specific deployment"),
	level: z
		.enum(["log", "warn", "error", "info", "debug", "trace"])
		.optional()
		.describe(
			"Filter by log level (recommended: filter by 'error' or 'warn' first)",
		),
	timeRange: z
		.enum([
			"30s",
			"1m",
			"2m",
			"5m",
			"30m",
			"1h",
			"4h",
			"12h",
			"24h",
			"7d",
			"30d",
		])
		.optional()
		.default("30m")
		.describe("Time range for logs (start with shorter ranges like 5m or 30m)"),
	limit: z
		.number()
		.optional()
		.default(20)
		.describe(
			"Maximum number of logs to return (keep low to avoid expensive queries)",
		),
});

export const getRequestLogsInput = z.object({
	projectId: z.string().describe("The project ID to get request logs for"),
	deploymentId: z.string().optional().describe("Filter by specific deployment"),
	timeRange: z
		.enum([
			"30s",
			"1m",
			"2m",
			"5m",
			"30m",
			"1h",
			"4h",
			"12h",
			"24h",
			"7d",
			"30d",
		])
		.optional()
		.default("30m")
		.describe("Time range for logs (start with shorter ranges like 5m or 30m)"),
	limit: z
		.number()
		.optional()
		.default(20)
		.describe(
			"Maximum number of logs to return (keep low to avoid expensive queries)",
		),
});

export const createDeploymentInput = z.object({
	projectId: z.string().describe("The project ID to deploy"),
	ref: z
		.string()
		.describe(
			"Git reference to deploy: commit SHA (full or short), branch name, tag name, or GitHub URL",
		),
});

// Tool definitions for MCP
export const listProjectsTool = {
	name: "list_projects",
	description:
		"List all projects in an organization. Use this to see what projects exist, their status, deployment URLs, and basic information.",
	inputSchema: listProjectsInput,
};

export const getProjectDetailsTool = {
	name: "get_project_details",
	description:
		"Get detailed information about a specific project including its configuration, latest deployment, repository info, and settings.",
	inputSchema: getProjectDetailsInput,
};

export const listDeploymentsTool = {
	name: "list_deployments",
	description:
		"List deployments for a project or organization. Shows deployment status, commit info, URLs, and timing information.",
	inputSchema: listDeploymentsInput,
};

export const getDeploymentLogsTool = {
	name: "get_deployment_logs",
	description:
		"Get build/deployment logs for a specific deployment. Useful for troubleshooting failed deployments or understanding build processes.",
	inputSchema: getDeploymentLogsInput,
};

export const getAnalyticsTool = {
	name: "get_analytics",
	description:
		"Get analytics and metrics for an organization or project. Includes deployment counts, success rates, request counts, and error rates.",
	inputSchema: getAnalyticsInput,
};

export const getLiveLogsTool = {
	name: "get_live_logs",
	description:
		"Get runtime console logs from deployed applications. Shows console.log, console.error, etc. output from running code.",
	inputSchema: getLiveLogsInput,
};

export const getRequestLogsTool = {
	name: "get_request_logs",
	description:
		"Get HTTP request logs for a project. Shows incoming requests, response codes, timing, and client information.",
	inputSchema: getRequestLogsInput,
};

export const createDeploymentTool = {
	name: "create_deployment",
	description:
		"Create a new deployment for a project from a git reference. Accepts a commit SHA (full or short), branch name, tag name, or GitHub URL. The ref will be resolved to the underlying commit and a new build will be triggered.",
	inputSchema: createDeploymentInput,
};

// Export all tools as an array
export const allTools = [
	listProjectsTool,
	getProjectDetailsTool,
	listDeploymentsTool,
	getDeploymentLogsTool,
	getAnalyticsTool,
	getLiveLogsTool,
	getRequestLogsTool,
	createDeploymentTool,
];

// Type exports
export type ListProjectsInput = z.infer<typeof listProjectsInput>;
export type GetProjectDetailsInput = z.infer<typeof getProjectDetailsInput>;
export type ListDeploymentsInput = z.infer<typeof listDeploymentsInput>;
export type GetDeploymentLogsInput = z.infer<typeof getDeploymentLogsInput>;
export type GetAnalyticsInput = z.infer<typeof getAnalyticsInput>;
export type GetLiveLogsInput = z.infer<typeof getLiveLogsInput>;
export type GetRequestLogsInput = z.infer<typeof getRequestLogsInput>;
export type CreateDeploymentInput = z.infer<typeof createDeploymentInput>;
