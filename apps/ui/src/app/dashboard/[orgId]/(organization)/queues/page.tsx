"use client";

import { ListChecks } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import {
	QueueMetricsCards,
	QueueMessagesTable,
	QueuesEmptyState,
} from "@/components/queues";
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

interface QueueInfo {
	id: string;
	name: string;
	maxAttempts: number;
	visibilityTimeoutSeconds: number;
	createdAt: string;
	updatedAt: string;
}

interface Project {
	id: string;
	name: string;
}

export default function OrganizationQueues() {
	const { selectedOrganization } = useDashboardContext();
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
		"/orgs/{id}/queues",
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

	const queues = useMemo(
		() => (data?.queues as QueueInfo[]) || [],
		[data?.queues],
	);

	const currentQueueId = useMemo(() => {
		if (selectedQueueId && queues.some((q) => q.id === selectedQueueId)) {
			return selectedQueueId;
		}
		return queues[0]?.id || null;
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
					id: selectedOrganization?.id ?? "",
					queueId: currentQueueId ?? "",
				},
			},
		},
		{
			enabled: !!selectedOrganization?.id && !!currentQueueId,
			refetchInterval: 5000,
		},
	);

	const { data: messagesData, isLoading: messagesLoading } = api.useQuery(
		"get",
		"/orgs/{id}/queues/{queueId}/messages",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
					queueId: currentQueueId ?? "",
				},
				query: { limit: "10" },
			},
		},
		{
			enabled: !!selectedOrganization?.id && !!currentQueueId,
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
						{queues.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">Queue:</span>
								<Select
									value={currentQueueId || ""}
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

				{currentQueueId && selectedOrganization && (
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
