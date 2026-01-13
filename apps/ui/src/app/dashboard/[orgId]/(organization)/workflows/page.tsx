"use client";

import { GitBranchPlus } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import {
	WorkflowExecutionsTable,
	WorkflowsEmptyState,
	type WorkflowExecution,
} from "@/components/workflows";
import {
	Card,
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
					<WorkflowsEmptyState
						title="No Workflows"
						description={
							selectedProject
								? `The project "${selectedProject.name}" does not have any workflow bindings.`
								: "No workflows found in this organization."
						}
					/>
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
					<WorkflowExecutionsTable
						executions={
							executionsData?.executions as WorkflowExecution[] | undefined
						}
						isLoading={executionsLoading}
						orgId={selectedOrganization.id}
						workflowId={currentWorkflowId}
					/>
				)}
			</div>
		</div>
	);
}
