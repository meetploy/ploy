"use client";

import {
	Activity,
	AlertTriangle,
	CheckCircle2,
	ChevronRight,
	Clock,
	Code2,
	ExternalLink,
	Folder,
	GitBranch,
	GitCommit,
	Rocket,
	XCircle,
} from "lucide-react";
import { useState } from "react";

import { AnalyticsMetricCard } from "@/components/analytics";

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	cn,
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	Tag,
} from "@meetploy/storybook";

// Types for tool results
interface AnalyticsData {
	timeRange: string;
	projects?: Array<{ id: string; name: string }>;
	deployments: {
		total: number;
		successful: number;
		failed: number;
		pending: number;
	};
	requests: {
		total: number;
		averageLatency: number | null;
		errorRate: number;
	};
	logs: {
		total: number;
		errors: number;
		warnings: number;
	};
}

interface DeploymentItem {
	id: string;
	projectId: string;
	status: string;
	commitSha: string | null;
	commitMessage: string | null;
	branch: string | null;
	url: string | null;
	errorMessage: string | null;
	createdAt: string;
	completedAt: string | null;
}

interface DeploymentsData {
	deployments: DeploymentItem[];
	total: number;
}

interface ProjectItem {
	id: string;
	name: string;
	description: string | null;
	status: string;
	kind: string;
	visibility: string;
	deploymentUrl: string | null;
	repository: {
		id: string;
		name: string;
		fullName: string;
	} | null;
	createdAt: string;
	updatedAt: string;
}

interface ProjectsData {
	projects: ProjectItem[];
	total: number;
}

interface CreateDeploymentData {
	success: boolean;
	deployment: {
		id: string;
		commitSha: string;
		branch: string;
		commitMessage: string | null;
		status: string;
		url: string;
	};
	resolvedFrom: {
		inputRef: string;
		refType: "sha" | "branch" | "tag" | "url";
	};
	message?: string;
}

interface ToolCall {
	name: string;
	arguments: Record<string, unknown>;
	result?: unknown;
}

// Tool name to human-readable label mapping
const toolLabels: Record<string, string> = {
	list_projects: "List Projects",
	get_project_details: "Get Project Details",
	list_deployments: "List Deployments",
	get_deployment_logs: "Get Build Logs",
	get_analytics: "Get Analytics",
	get_live_logs: "Get Live Logs",
	get_request_logs: "Get Request Logs",
	create_deployment: "Create Deployment",
};

// Collapsible component to show all tool calls with their details
export function AIToolCallsCollapsible({
	toolCalls,
	defaultOpen = false,
}: {
	toolCalls: ToolCall[];
	defaultOpen?: boolean;
}) {
	const [isOpen, setIsOpen] = useState(defaultOpen);

	if (!toolCalls || toolCalls.length === 0) {
		return null;
	}

	// Group tool calls by round
	const groupedByRound = toolCalls.reduce<Record<number, ToolCall[]>>(
		(acc, tc) => {
			const round = (tc as ToolCall & { round?: number }).round ?? 1;
			if (!acc[round]) {
				acc[round] = [];
			}
			acc[round].push(tc);
			return acc;
		},
		{},
	);

	const rounds = Object.keys(groupedByRound)
		.map(Number)
		.sort((a, b) => a - b);
	const hasMultipleRounds = rounds.length > 1;

	return (
		<Collapsible open={isOpen} onOpenChange={setIsOpen} className="mb-2">
			<CollapsibleTrigger className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors group">
				<ChevronRight
					className={cn("h-3 w-3 transition-transform", isOpen && "rotate-90")}
				/>
				<Code2 className="h-3 w-3" />
				<span>
					{toolCalls.length} tool call{toolCalls.length !== 1 ? "s" : ""}
					{hasMultipleRounds && ` in ${String(rounds.length)} rounds`}
				</span>
			</CollapsibleTrigger>
			<CollapsibleContent className="mt-2 space-y-2">
				{hasMultipleRounds
					? // Show grouped by round
						rounds.map((round) => (
							<div key={round} className="space-y-1.5">
								<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide">
									Round {round}
								</div>
								{groupedByRound[round]?.map((tc, i) => (
									<ToolCallDetail
										key={`${round}-${tc.name}-${i}`}
										toolCall={tc}
									/>
								))}
							</div>
						))
					: // Single round - no grouping header
						toolCalls.map((tc, i) => (
							<ToolCallDetail key={`${tc.name}-${i}`} toolCall={tc} />
						))}
			</CollapsibleContent>
		</Collapsible>
	);
}

// Streaming tool call display - shows tool calls as they arrive in real-time
export function StreamingToolCall({ toolCalls }: { toolCalls: ToolCall[] }) {
	// Group tool calls by round
	const groupedByRound = toolCalls.reduce<Record<number, ToolCall[]>>(
		(acc, tc) => {
			const round = (tc as ToolCall & { round?: number }).round ?? 1;
			if (!acc[round]) {
				acc[round] = [];
			}
			acc[round].push(tc);
			return acc;
		},
		{},
	);

	const rounds = Object.keys(groupedByRound)
		.map(Number)
		.sort((a, b) => a - b);
	const hasMultipleRounds = rounds.length > 1;

	return (
		<div className="space-y-2">
			{hasMultipleRounds ? (
				// Show grouped by round
				rounds.map((round) => (
					<div key={round} className="space-y-1.5">
						<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide flex items-center gap-1.5">
							<Code2 className="h-3 w-3" />
							Round {round}
						</div>
						{groupedByRound[round]?.map((tc, i) => (
							<StreamingToolCallItem
								key={`${round}-${tc.name}-${i}`}
								toolCall={tc}
							/>
						))}
					</div>
				))
			) : (
				// Single round
				<>
					<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide flex items-center gap-1.5">
						<Code2 className="h-3 w-3" />
						Tool calls
					</div>
					{toolCalls.map((tc, i) => (
						<StreamingToolCallItem key={`${tc.name}-${i}`} toolCall={tc} />
					))}
				</>
			)}
		</div>
	);
}

// Individual streaming tool call item (expandable to show full result)
function StreamingToolCallItem({ toolCall }: { toolCall: ToolCall }) {
	const [isOpen, setIsOpen] = useState(false);
	const label = toolLabels[toolCall.name] ?? toolCall.name;

	// Filter out internal fields from arguments display
	const displayArgs = Object.entries(toolCall.arguments ?? {}).filter(
		([key]) => !["organizationId"].includes(key),
	);

	const hasResult = toolCall.result !== undefined && toolCall.result !== null;

	return (
		<div className="bg-background/50 rounded text-xs overflow-hidden">
			<Collapsible open={isOpen} onOpenChange={setIsOpen}>
				<CollapsibleTrigger className="w-full flex items-center justify-between gap-2 px-2 py-1.5 hover:bg-muted/30 transition-colors">
					<div className="flex items-center gap-2 min-w-0">
						<ChevronRight
							className={cn(
								"h-3 w-3 flex-shrink-0 text-muted-foreground transition-transform",
								isOpen && "rotate-90",
							)}
						/>
						<span className="font-medium truncate">{label}</span>
						{displayArgs.length > 0 && (
							<span className="text-muted-foreground truncate">
								(
								{displayArgs
									.map(([k, v]) => `${k}: ${formatArgValue(v)}`)
									.join(", ")}
								)
							</span>
						)}
					</div>
					{hasResult ? (
						<Tag
							variant="success"
							className="text-[10px] px-1.5 py-0 flex-shrink-0"
						>
							{getResultSummary(toolCall)}
						</Tag>
					) : null}
				</CollapsibleTrigger>
				<CollapsibleContent>
					<div className="border-t border-border/30 px-2 py-2 space-y-2">
						{/* Arguments */}
						<div>
							<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1">
								Query
							</div>
							<pre className="text-[11px] bg-muted/50 rounded px-2 py-1.5 overflow-x-auto">
								{JSON.stringify(toolCall.arguments, null, 2)}
							</pre>
						</div>
						{/* Result */}
						{hasResult && (
							<div>
								<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1">
									Result
								</div>
								<pre className="text-[11px] bg-muted/50 rounded px-2 py-1.5 overflow-x-auto max-h-48 overflow-y-auto">
									{JSON.stringify(toolCall.result, null, 2)}
								</pre>
							</div>
						)}
					</div>
				</CollapsibleContent>
			</Collapsible>
		</div>
	);
}

// Individual tool call detail component
function ToolCallDetail({ toolCall }: { toolCall: ToolCall }) {
	const [isOpen, setIsOpen] = useState(false);
	const label = toolLabels[toolCall.name] ?? toolCall.name;

	// Filter out internal/large fields from arguments display
	const displayArgs = Object.entries(toolCall.arguments ?? {}).filter(
		([key]) => !["organizationId"].includes(key),
	);

	return (
		<div className="border border-border/50 rounded-md bg-muted/30 overflow-hidden">
			<Collapsible open={isOpen} onOpenChange={setIsOpen}>
				<CollapsibleTrigger className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs hover:bg-muted/50 transition-colors">
					<div className="flex items-center gap-2 min-w-0">
						<ChevronRight
							className={cn(
								"h-3 w-3 flex-shrink-0 text-muted-foreground transition-transform",
								isOpen && "rotate-90",
							)}
						/>
						<span className="font-medium truncate">{label}</span>
						{displayArgs.length > 0 && (
							<span className="text-muted-foreground truncate">
								(
								{displayArgs
									.map(([k, v]) => `${k}: ${formatArgValue(v)}`)
									.join(", ")}
								)
							</span>
						)}
					</div>
					{toolCall.result !== undefined && toolCall.result !== null ? (
						<Tag
							variant="default"
							className="text-[10px] px-1.5 py-0 flex-shrink-0"
						>
							{getResultSummary(toolCall)}
						</Tag>
					) : null}
				</CollapsibleTrigger>
				<CollapsibleContent>
					<div className="border-t border-border/50 px-2.5 py-2 space-y-2">
						{/* Arguments */}
						<div>
							<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1">
								Query
							</div>
							<pre className="text-[11px] bg-background/50 rounded px-2 py-1.5 overflow-x-auto">
								{JSON.stringify(toolCall.arguments, null, 2)}
							</pre>
						</div>
						{/* Result */}
						{toolCall.result !== undefined && toolCall.result !== null && (
							<div>
								<div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide mb-1">
									Result
								</div>
								<pre className="text-[11px] bg-background/50 rounded px-2 py-1.5 overflow-x-auto max-h-48 overflow-y-auto">
									{JSON.stringify(toolCall.result, null, 2)}
								</pre>
							</div>
						)}
					</div>
				</CollapsibleContent>
			</Collapsible>
		</div>
	);
}

// Format argument value for display
function formatArgValue(value: unknown): string {
	if (typeof value === "string") {
		return value.length > 20 ? `"${value.substring(0, 20)}..."` : `"${value}"`;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	return JSON.stringify(value);
}

// Get a brief summary of the result
function getResultSummary(toolCall: ToolCall): string {
	const result = toolCall.result as Record<string, unknown>;
	if (!result) {
		return "no result";
	}

	if ("total" in result && typeof result.total === "number") {
		return `${result.total} items`;
	}
	if ("logs" in result && Array.isArray(result.logs)) {
		if ("total" in result && result.total === null) {
			return "Off for this project";
		}
		return `${result.logs.length} logs`;
	}
	if ("deployments" in result && Array.isArray(result.deployments)) {
		return `${result.deployments.length} deployments`;
	}
	if ("projects" in result && Array.isArray(result.projects)) {
		return `${result.projects.length} projects`;
	}
	if ("success" in result) {
		return result.success ? "success" : "failed";
	}
	if ("error" in result) {
		return "error";
	}
	return "done";
}

// Main dispatcher component for rich tool results
export function AIToolResultRenderer({ toolCall }: { toolCall: ToolCall }) {
	if (!toolCall.result) {
		return null;
	}

	switch (toolCall.name) {
		case "get_analytics":
			return <AnalyticsResult data={toolCall.result as AnalyticsData} />;
		case "list_deployments":
			return <DeploymentsResult data={toolCall.result as DeploymentsData} />;
		case "list_projects":
			return <ProjectsResult data={toolCall.result as ProjectsData} />;
		case "create_deployment":
			return (
				<CreateDeploymentResult
					data={toolCall.result as CreateDeploymentData}
				/>
			);
		default:
			return null;
	}
}

// Analytics Result Component
function AnalyticsResult({ data }: { data: AnalyticsData }) {
	const successRate =
		data.deployments.total > 0
			? Math.round((data.deployments.successful / data.deployments.total) * 100)
			: 0;

	return (
		<div className="mt-3 space-y-3">
			<div className="text-xs text-muted-foreground">
				Analytics for {data.timeRange}
			</div>
			<div className="grid grid-cols-2 gap-2">
				<AnalyticsMetricCard
					title="Deployments"
					value={data.deployments.total}
					icon={Rocket}
					iconColor="text-blue-500"
					className="py-2"
				/>
				<AnalyticsMetricCard
					title="Success Rate"
					value={`${successRate}%`}
					icon={CheckCircle2}
					iconColor={successRate >= 90 ? "text-green-500" : "text-yellow-500"}
					className="py-2"
				/>
				<AnalyticsMetricCard
					title="Requests"
					value={data.requests.total.toLocaleString()}
					icon={Activity}
					iconColor="text-purple-500"
					className="py-2"
				/>
				<AnalyticsMetricCard
					title="Errors"
					value={data.logs.errors}
					icon={AlertTriangle}
					iconColor={data.logs.errors > 0 ? "text-red-500" : "text-green-500"}
					className="py-2"
				/>
			</div>
			{data.deployments.failed > 0 && (
				<div className="text-xs text-red-500">
					{data.deployments.failed} failed deployment
					{data.deployments.failed > 1 ? "s" : ""} in this period
				</div>
			)}
		</div>
	);
}

// Deployments Result Component
function DeploymentsResult({ data }: { data: DeploymentsData }) {
	const displayDeployments = data.deployments.slice(0, 5);
	const remaining = data.total - displayDeployments.length;

	return (
		<div className="mt-3 space-y-2">
			<div className="text-xs text-muted-foreground">
				{data.total} deployment{data.total !== 1 ? "s" : ""} found
			</div>
			<div className="space-y-2">
				{displayDeployments.map((deployment) => (
					<DeploymentCard key={deployment.id} deployment={deployment} />
				))}
			</div>
			{remaining > 0 && (
				<div className="text-xs text-muted-foreground text-center">
					+ {remaining} more deployment{remaining > 1 ? "s" : ""}
				</div>
			)}
		</div>
	);
}

function DeploymentCard({ deployment }: { deployment: DeploymentItem }) {
	const statusConfig: Record<
		string,
		{ color: string; icon: typeof CheckCircle2; label: string }
	> = {
		success: { color: "text-green-500", icon: CheckCircle2, label: "Success" },
		failure: { color: "text-red-500", icon: XCircle, label: "Failed" },
		pending: { color: "text-yellow-500", icon: Clock, label: "Pending" },
		syncing: { color: "text-blue-500", icon: Clock, label: "Syncing" },
		building: { color: "text-blue-500", icon: Clock, label: "Building" },
		uploading: { color: "text-blue-500", icon: Clock, label: "Uploading" },
	};

	const status = statusConfig[deployment.status] ?? statusConfig.pending;
	const StatusIcon = status.icon;
	const timeAgo = getRelativeTime(deployment.createdAt);

	return (
		<Card className="py-2">
			<CardContent className="p-3">
				<div className="flex items-start justify-between gap-2">
					<div className="flex-1 min-w-0">
						<div className="flex items-center gap-2">
							<StatusIcon
								className={cn("h-4 w-4 flex-shrink-0", status.color)}
							/>
							<span className="text-sm font-medium truncate">
								{deployment.commitMessage ?? "No commit message"}
							</span>
						</div>
						<div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground">
							{deployment.branch && (
								<span className="flex items-center gap-1">
									<GitBranch className="h-3 w-3" />
									{deployment.branch}
								</span>
							)}
							<span>{timeAgo}</span>
						</div>
					</div>
					{deployment.url && (
						<a
							href={deployment.url}
							target="_blank"
							rel="noopener noreferrer"
							className="text-muted-foreground hover:text-foreground"
						>
							<ExternalLink className="h-4 w-4" />
						</a>
					)}
				</div>
				{deployment.errorMessage && (
					<div className="mt-2 text-xs text-red-500 truncate">
						{deployment.errorMessage}
					</div>
				)}
			</CardContent>
		</Card>
	);
}

// Projects Result Component
function ProjectsResult({ data }: { data: ProjectsData }) {
	return (
		<div className="mt-3 space-y-2">
			<div className="text-xs text-muted-foreground">
				{data.total} project{data.total !== 1 ? "s" : ""} found
			</div>
			<div className="grid gap-2">
				{data.projects.map((project) => (
					<ProjectCard key={project.id} project={project} />
				))}
			</div>
		</div>
	);
}

function ProjectCard({ project }: { project: ProjectItem }) {
	return (
		<Card className="py-2">
			<CardHeader className="p-3 pb-0">
				<div className="flex items-center justify-between">
					<CardTitle className="text-sm font-medium flex items-center gap-2">
						<Folder className="h-4 w-4 text-muted-foreground" />
						{project.name}
					</CardTitle>
					<Tag variant={project.status === "active" ? "success" : "default"}>
						{project.kind}
					</Tag>
				</div>
			</CardHeader>
			<CardContent className="p-3 pt-2">
				<div className="text-xs text-muted-foreground space-y-1">
					{project.repository && (
						<div className="flex items-center gap-1">
							<GitBranch className="h-3 w-3" />
							{project.repository.fullName}
						</div>
					)}
					{project.deploymentUrl && (
						<a
							href={project.deploymentUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="flex items-center gap-1 hover:text-foreground"
						>
							<ExternalLink className="h-3 w-3" />
							{project.deploymentUrl.replace(/^https?:\/\//, "")}
						</a>
					)}
				</div>
			</CardContent>
		</Card>
	);
}

// Utility function for relative time
function getRelativeTime(dateString: string): string {
	const date = new Date(dateString);
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) {
		return "just now";
	}
	if (diffMins < 60) {
		return `${diffMins}m ago`;
	}
	if (diffHours < 24) {
		return `${diffHours}h ago`;
	}
	if (diffDays < 7) {
		return `${diffDays}d ago`;
	}
	return date.toLocaleDateString();
}

// Create Deployment Result Component
function CreateDeploymentResult({ data }: { data: CreateDeploymentData }) {
	const refTypeLabels: Record<string, string> = {
		sha: "Commit SHA",
		branch: "Branch",
		tag: "Tag",
		url: "GitHub URL",
	};

	return (
		<Card className="mt-3">
			<CardContent className="p-3">
				<div className="flex items-center gap-2 text-green-600">
					<CheckCircle2 className="h-4 w-4" />
					<span className="font-medium">
						{data.message ?? "Deployment Created"}
					</span>
				</div>
				<div className="mt-2 space-y-1.5 text-sm">
					<div className="flex items-center gap-2">
						<span className="text-muted-foreground">Resolved from:</span>
						<code className="bg-muted px-1.5 py-0.5 rounded text-xs">
							{data.resolvedFrom.inputRef}
						</code>
						<Tag className="text-xs">
							{refTypeLabels[data.resolvedFrom.refType]}
						</Tag>
					</div>
					<div className="flex items-center gap-2">
						<GitCommit className="h-3.5 w-3.5 text-muted-foreground" />
						<code className="text-xs">
							{data.deployment.commitSha.substring(0, 7)}
						</code>
					</div>
					<div className="flex items-center gap-2">
						<GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
						<span className="text-xs">{data.deployment.branch}</span>
					</div>
					{data.deployment.commitMessage && (
						<p className="text-xs text-muted-foreground truncate pl-5">
							{data.deployment.commitMessage}
						</p>
					)}
					<div className="flex items-center gap-2 pt-1">
						<Rocket className="h-3.5 w-3.5 text-muted-foreground" />
						<Tag
							variant={
								data.deployment.status === "pending" ? "warning" : "success"
							}
							className="text-xs"
						>
							{data.deployment.status}
						</Tag>
					</div>
				</div>
			</CardContent>
		</Card>
	);
}
