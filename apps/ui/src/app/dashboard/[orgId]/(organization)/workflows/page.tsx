"use client";

import {
	Ban,
	CheckCircle2,
	ChevronRight,
	Clock,
	GitBranchPlus,
	Loader2,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import { Badge } from "@/lib/components/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

interface WorkflowInfo {
	id: string;
	name: string;
	createdAt: string;
	updatedAt: string;
}

interface Project {
	id: string;
	name: string;
}

function ExecutionStatusBadge({ status }: { status: string }) {
	switch (status) {
		case "PENDING":
			return (
				<Badge variant="outline" className="gap-1">
					<Clock className="h-3 w-3" />
					Pending
				</Badge>
			);
		case "RUNNING":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-blue-500 text-blue-500"
				>
					<Loader2 className="h-3 w-3 animate-spin" />
					Running
				</Badge>
			);
		case "COMPLETED":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-green-500 text-green-500"
				>
					<CheckCircle2 className="h-3 w-3" />
					Completed
				</Badge>
			);
		case "FAILED":
			return (
				<Badge variant="outline" className="gap-1 border-red-500 text-red-500">
					<XCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		case "CANCELLED":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-gray-500 text-gray-500"
				>
					<Ban className="h-3 w-3" />
					Cancelled
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
}

function formatDuration(ms: number | null): string {
	if (ms === null) {
		return "-";
	}
	if (ms < 1000) {
		return `${ms}ms`;
	}
	if (ms < 60000) {
		return `${(ms / 1000).toFixed(1)}s`;
	}
	return `${(ms / 60000).toFixed(1)}m`;
}

export default function OrganizationWorkflows() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");
	const workflowIdParam = searchParams.get("workflow");

	const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(
		workflowIdParam,
	);

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			params.delete("workflow");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	const updateWorkflowQueryParam = useCallback(
		(workflowId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("workflow", workflowId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
			setSelectedWorkflowId(workflowId);
		},
		[searchParams, router, pathname],
	);

	const { data: projectsData, isLoading: isLoadingProjects } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
				},
			},
		},
		{
			enabled: !!selectedOrganization?.id,
		},
	);

	const projects = useMemo(
		() => (projectsData?.projects as Project[]) || [],
		[projectsData?.projects],
	);

	const selectedProjectId = useMemo(() => {
		if (projectIdParam === "all") {
			return "all";
		}
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return "all";
	}, [projects, projectIdParam]);

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/workflows",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
				},
				query: {
					projectId:
						selectedProjectId !== "all" ? selectedProjectId : undefined,
				},
			},
		},
		{
			enabled: !!selectedOrganization?.id,
		},
	);

	const workflows = useMemo(
		() => (data?.workflows as WorkflowInfo[]) || [],
		[data?.workflows],
	);

	const currentWorkflowId = useMemo(() => {
		if (
			selectedWorkflowId &&
			workflows.some((w) => w.id === selectedWorkflowId)
		) {
			return selectedWorkflowId;
		}
		return workflows[0]?.id || null;
	}, [workflows, selectedWorkflowId]);

	const currentWorkflow = workflows.find((w) => w.id === currentWorkflowId);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);

	const { data: executionsData, isLoading: executionsLoading } = api.useQuery(
		"get",
		"/orgs/{id}/workflows/{workflowId}/executions",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
					workflowId: currentWorkflowId ?? "",
				},
				query: { limit: "20" },
			},
		},
		{
			enabled: !!selectedOrganization?.id && !!currentWorkflowId,
			refetchInterval: 5000,
		},
	);

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
					<div className="text-center py-8 text-muted-foreground">
						Loading...
					</div>
				</div>
			</div>
		);
	}

	if (projects.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<GitBranchPlus className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using workflows.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (workflows.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId || "all"}
								onValueChange={updateProjectQueryParam}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select project" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">All Projects</SelectItem>
									{projects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<GitBranchPlus className="h-5 w-5" />
								No Workflows
							</CardTitle>
							<CardDescription>
								{selectedProject
									? `The project "${selectedProject.name}" does not have any workflow bindings.`
									: "No workflows found in this organization."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								To use workflows, add workflow bindings in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`workflow:
  ORDER_FLOW: order-processing
  ONBOARDING: user-onboarding`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This creates two workflow bindings:{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.ORDER_FLOW
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.ONBOARDING
								</code>
								. Workflows are automatically created when first deployed.
							</p>
						</CardContent>
					</Card>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
					<div className="flex items-center gap-4">
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId || "all"}
								onValueChange={updateProjectQueryParam}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select project" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">All Projects</SelectItem>
									{projects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						{workflows.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">Workflow:</span>
								<Select
									value={currentWorkflowId || ""}
									onValueChange={updateWorkflowQueryParam}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select workflow" />
									</SelectTrigger>
									<SelectContent>
										{workflows.map((workflow) => (
											<SelectItem key={workflow.id} value={workflow.id}>
												{workflow.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentWorkflow && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							Workflow:{" "}
							<code className="font-mono">{currentWorkflow.name}</code>
						</span>
					</div>
				)}

				{currentWorkflowId && selectedOrganization && (
					<Card>
						<CardHeader>
							<CardTitle>Recent Executions</CardTitle>
							<CardDescription>
								Workflow executions (auto-refreshes every 5 seconds)
							</CardDescription>
						</CardHeader>
						<CardContent>
							{executionsLoading ? (
								<div className="flex items-center justify-center py-8">
									<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
								</div>
							) : executionsData?.executions?.length === 0 ? (
								<div className="flex items-center justify-center py-8 text-muted-foreground">
									No executions for this workflow
								</div>
							) : (
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>ID</TableHead>
											<TableHead>Status</TableHead>
											<TableHead>Steps</TableHead>
											<TableHead>Duration</TableHead>
											<TableHead>Started</TableHead>
											<TableHead />
										</TableRow>
									</TableHeader>
									<TableBody>
										{executionsData?.executions?.map((execution) => (
											<TableRow key={execution.id}>
												<TableCell className="font-mono text-xs">
													{execution.id.slice(0, 8)}...
												</TableCell>
												<TableCell>
													<ExecutionStatusBadge status={execution.status} />
												</TableCell>
												<TableCell>
													<span className="text-sm">
														{execution.stepsCompleted}/{execution.stepsCount}
													</span>
												</TableCell>
												<TableCell className="text-sm">
													{formatDuration(execution.durationMs)}
												</TableCell>
												<TableCell className="text-xs text-muted-foreground">
													{execution.startedAt
														? new Date(execution.startedAt).toLocaleString()
														: "-"}
												</TableCell>
												<TableCell>
													{execution.sourceProjectId ? (
														<Link
															href={`/dashboard/${selectedOrganization?.id}/${execution.sourceProjectId}/workflows/${execution.workflowId}/${execution.id}`}
															className="flex items-center text-sm text-primary hover:underline"
														>
															View
															<ChevronRight className="h-4 w-4" />
														</Link>
													) : (
														<span className="text-sm text-muted-foreground">
															-
														</span>
													)}
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							)}
						</CardContent>
					</Card>
				)}
			</div>
		</div>
	);
}
