"use client";

import { ScrollText } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useMemo } from "react";

import { ProjectLogs } from "@/components/project-logs";
import { useLogsQueryParams } from "@/hooks/use-logs-query-params";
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

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
}

export function OrganizationLogsClient({ orgId, initialProjectsData }: Props) {
	const api = useApi();
	const searchParams = useSearchParams();
	const { update } = useLogsQueryParams();
	const projectIdParam = searchParams.get("project");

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

	// Derive selected project ID from URL or default to first project
	const selectedProjectId = useMemo(() => {
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return projects[0]?.id ?? null;
	}, [projects, projectIdParam]);

	if (isLoadingProjects) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Logs</h2>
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
					<h2 className="text-3xl font-bold tracking-tight">Logs</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<ScrollText className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start viewing logs.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Logs</h2>
					<div className="flex items-center gap-2">
						<span className="text-sm text-muted-foreground">Project:</span>
						<Select
							value={selectedProjectId ?? ""}
							onValueChange={(projectId) => {
								// Deployments and traces belong to the previous project.
								update({
									project: projectId || null,
									deployment: null,
									trace: null,
								});
							}}
						>
							<SelectTrigger className="w-[200px]">
								<SelectValue placeholder="Select project" />
							</SelectTrigger>
							<SelectContent>
								{projects.map((project) => (
									<SelectItem key={project.id} value={project.id}>
										{project.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</div>

				{selectedProjectId && <ProjectLogs projectId={selectedProjectId} />}
			</div>
		</div>
	);
}
