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

export const searchResourcesInput = z.object({
	query: z
		.string()
		.min(1)
		.describe(
			"Name fragment or exact ID of an organization, project, deployment, database, queue, workflow, cache, state, file storage, or domain",
		),
	organizationId: z
		.string()
		.optional()
		.describe("Organization the user is viewing; its matches rank first"),
});

export const listOrganizationsInput = z.object({});

export const listResourcesInput = z.object({
	organizationId: z
		.string()
		.describe("The organization ID to list resources for"),
	kind: z
		.enum(["database", "queue", "workflow", "cache", "state", "file_storage"])
		.describe("Which resource type to list"),
	projectId: z
		.string()
		.optional()
		.describe("Only list resources bound to this project"),
});

export const getDeploymentDetailsInput = z.object({
	deploymentId: z.string().describe("The deployment ID to inspect"),
});

export const listDomainsInput = z.object({
	organizationId: z
		.string()
		.describe("The organization ID to list domains for"),
	projectId: z
		.string()
		.optional()
		.describe("Only list custom domains attached to this project"),
});

export const listWorkflowExecutionsInput = z.object({
	workflowId: z.string().describe("The workflow ID to list executions for"),
	status: z
		.enum(["pending", "running", "completed", "failed", "cancelled"])
		.optional()
		.describe("Filter by execution status"),
	limit: z
		.number()
		.optional()
		.default(10)
		.describe("Maximum number of executions to return"),
});

export const getQueueStatsInput = z.object({
	queueId: z.string().describe("The queue ID to get message stats for"),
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

export const searchResourcesTool = {
	name: "search_resources",
	description:
		"Find organizations, projects, deployments, databases, queues, workflows, caches, states, file storages, and domains by name or exact ID. Use this first when the user mentions something by name and you need its ID. Results include a dashboard path.",
	inputSchema: searchResourcesInput,
};

export const listOrganizationsTool = {
	name: "list_organizations",
	description:
		"List the organizations the current user belongs to, with plan and role.",
	inputSchema: listOrganizationsInput,
};

export const listResourcesTool = {
	name: "list_resources",
	description:
		"List platform resources (databases, queues, workflows, caches, states, file storages) in an organization, including which projects they are bound to and the binding names.",
	inputSchema: listResourcesInput,
};

export const getDeploymentDetailsTool = {
	name: "get_deployment_details",
	description:
		"Get full details for a single deployment: status, commit, branch, URL, timing, error message, and the project it belongs to.",
	inputSchema: getDeploymentDetailsInput,
};

export const listDomainsTool = {
	name: "list_domains",
	description:
		"List organization domains (with DNS management mode and verification) and project custom domains (with branch/redirect targets).",
	inputSchema: listDomainsInput,
};

export const listWorkflowExecutionsTool = {
	name: "list_workflow_executions",
	description:
		"List recent executions of a workflow with status, timing, and error messages. Useful for debugging failed or stuck workflows.",
	inputSchema: listWorkflowExecutionsInput,
};

export const getQueueStatsTool = {
	name: "get_queue_stats",
	description:
		"Get message counts by status (pending, processing, acknowledged, failed, dead_letter) for a queue, plus its configuration.",
	inputSchema: getQueueStatsInput,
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
	searchResourcesTool,
	listOrganizationsTool,
	listResourcesTool,
	getDeploymentDetailsTool,
	listDomainsTool,
	listWorkflowExecutionsTool,
	getQueueStatsTool,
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
export type SearchResourcesInput = z.infer<typeof searchResourcesInput>;
export type ListOrganizationsInput = z.infer<typeof listOrganizationsInput>;
export type ListResourcesInput = z.infer<typeof listResourcesInput>;
export type GetDeploymentDetailsInput = z.infer<
	typeof getDeploymentDetailsInput
>;
export type ListDomainsInput = z.infer<typeof listDomainsInput>;
export type ListWorkflowExecutionsInput = z.infer<
	typeof listWorkflowExecutionsInput
>;
export type GetQueueStatsInput = z.infer<typeof getQueueStatsInput>;
