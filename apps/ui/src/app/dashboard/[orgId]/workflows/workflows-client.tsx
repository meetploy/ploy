"use client";

import { GitBranchPlus } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import { OrganizationLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import {
	WorkflowExecutionsTable,
	WorkflowsEmptyState,
	type WorkflowExecution,
} from "@/components/workflows";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	Card,
	CardDescription,
	CardHeader,
	CardTitle,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type WorkflowsResponse =
	paths["/orgs/{id}/workflows"]["get"]["responses"][200]["content"]["application/json"];

interface WorkflowInfo {
	id: string;
	name: string;
	createdAt: string;
	updatedAt: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialWorkflowsData: WorkflowsResponse | null;
}

export function OrganizationWorkflowsClient({
	orgId,
	initialProjectsData,
	initialWorkflowsData,
}: Props) {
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
					id: orgId,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: initialProjectsData ?? undefined,
		},
	);

	const projects = useMemo(
		() => projectsData?.projects ?? [],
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

	// The server prefetches workflows for the default view (no project filter).
	// Seed the query with that data only when the current view matches those
	// params; filtered queries fetch fresh on the client.
	const isDefaultWorkflowsQuery = selectedProjectId === "all";

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/workflows",
		{
			params: {
				path: {
					id: orgId,
				},
				query: {
					projectId:
						selectedProjectId !== "all" ? selectedProjectId : undefined,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: isDefaultWorkflowsQuery
				? (initialWorkflowsData ?? undefined)
				: undefined,
		},
	);

	const workflows = useMemo(
		() => (data?.workflows as WorkflowInfo[]) ?? [],
		[data?.workflows],
	);

	const currentWorkflowId = useMemo(() => {
		if (
			selectedWorkflowId &&
			workflows.some((w) => w.id === selectedWorkflowId)
		) {
			return selectedWorkflowId;
		}
		return workflows[0]?.id ?? null;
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
					id: orgId,
					workflowId: currentWorkflowId ?? "",
				},
				query: { limit: "20" },
			},
		},
		{
			enabled: !!orgId && !!currentWorkflowId,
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
								value={selectedProjectId ?? "all"}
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
								value={selectedProjectId ?? "all"}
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
									value={currentWorkflowId ?? ""}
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

				<OrganizationLogsOffNote
					place="workflows"
					projects={projects}
					selectedId={selectedProjectId}
				/>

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
						orgId={orgId}
						workflowId={currentWorkflowId}
					/>
				)}
			</div>
		</div>
	);
}
