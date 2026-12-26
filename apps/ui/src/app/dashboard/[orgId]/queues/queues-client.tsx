"use client";

import { ListChecks } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import {
	QueueMetricsCards,
	QueueMessagesTable,
	QueuesEmptyState,
} from "@/components/queues";
import { OrganizationLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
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
export type QueuesResponse =
	paths["/orgs/{id}/queues"]["get"]["responses"][200]["content"]["application/json"];

interface QueueInfo {
	id: string;
	name: string;
	maxAttempts: number;
	visibilityTimeoutSeconds: number;
	createdAt: string;
	updatedAt: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialQueuesData: QueuesResponse | null;
}

export function OrganizationQueuesClient({
	orgId,
	initialProjectsData,
	initialQueuesData,
}: Props) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");
	const queueIdParam = searchParams.get("queue");

	const [selectedQueueId, setSelectedQueueId] = useState<string | null>(
		queueIdParam,
	);

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			params.delete("queue");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	const updateQueueQueryParam = useCallback(
		(queueId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("queue", queueId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
			setSelectedQueueId(queueId);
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

	// The server prefetches queues for the default view (all projects). Only seed
	// the query with that data when the current selection matches the default so a
	// filtered project view fetches fresh on the client.
	const isDefaultQueuesQuery = selectedProjectId === "all";

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/queues",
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
			initialData: isDefaultQueuesQuery
				? (initialQueuesData ?? undefined)
				: undefined,
		},
	);

	const queues = useMemo(
		() => (data?.queues as QueueInfo[]) ?? [],
		[data?.queues],
	);

	const currentQueueId = useMemo(() => {
		if (selectedQueueId && queues.some((q) => q.id === selectedQueueId)) {
			return selectedQueueId;
		}
		return queues[0]?.id ?? null;
	}, [queues, selectedQueueId]);

	const currentQueue = queues.find((q) => q.id === currentQueueId);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);

	const { data: metricsData, isLoading: metricsLoading } = api.useQuery(
		"get",
		"/orgs/{id}/queues/{queueId}/metrics",
		{
			params: {
				path: {
					id: orgId,
					queueId: currentQueueId ?? "",
				},
			},
		},
		{
			enabled: !!orgId && !!currentQueueId,
			refetchInterval: 5000,
		},
	);

	const { data: messagesData, isLoading: messagesLoading } = api.useQuery(
		"get",
		"/orgs/{id}/queues/{queueId}/messages",
		{
			params: {
				path: {
					id: orgId,
					queueId: currentQueueId ?? "",
				},
				query: { limit: "10" },
			},
		},
		{
			enabled: !!orgId && !!currentQueueId,
			refetchInterval: 5000,
		},
	);

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Queues</h2>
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
					<h2 className="text-3xl font-bold tracking-tight">Queues</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<ListChecks className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using queues.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (queues.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Queues</h2>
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
					<QueuesEmptyState
						title="No Queues"
						description={
							selectedProject
								? `The project "${selectedProject.name}" does not have any queue bindings.`
								: "No queues found in this organization."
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
					<h2 className="text-3xl font-bold tracking-tight">Queues</h2>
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
						{queues.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">Queue:</span>
								<Select
									value={currentQueueId ?? ""}
									onValueChange={updateQueueQueryParam}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select queue" />
									</SelectTrigger>
									<SelectContent>
										{queues.map((queue) => (
											<SelectItem key={queue.id} value={queue.id}>
												{queue.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				<OrganizationLogsOffNote
					place="queues"
					projects={projects}
					selectedId={selectedProjectId}
				/>

				{currentQueue && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							Queue: <code className="font-mono">{currentQueue.name}</code>
						</span>
						<span>Max attempts: {currentQueue.maxAttempts}</span>
						<span>
							Visibility timeout: {currentQueue.visibilityTimeoutSeconds}s
						</span>
					</div>
				)}

				{currentQueueId && (
					<>
						<QueueMetricsCards
							metrics={metricsData?.metrics}
							isLoading={metricsLoading}
						/>

						<QueueMessagesTable
							messages={messagesData?.messages}
							isLoading={messagesLoading}
						/>
					</>
				)}
			</div>
		</div>
	);
}
