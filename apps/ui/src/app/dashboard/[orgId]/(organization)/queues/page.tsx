"use client";

import {
	AlertCircle,
	CheckCircle2,
	Clock,
	ListChecks,
	Loader2,
	MailWarning,
	XCircle,
} from "lucide-react";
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

function StatusBadge({ status }: { status: string }) {
	switch (status) {
		case "PENDING":
			return (
				<Badge variant="outline" className="gap-1">
					<Clock className="h-3 w-3" />
					Pending
				</Badge>
			);
		case "PROCESSING":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-blue-500 text-blue-500"
				>
					<Loader2 className="h-3 w-3 animate-spin" />
					Processing
				</Badge>
			);
		case "ACKNOWLEDGED":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-green-500 text-green-500"
				>
					<CheckCircle2 className="h-3 w-3" />
					Acknowledged
				</Badge>
			);
		case "FAILED":
			return (
				<Badge variant="outline" className="gap-1 border-red-500 text-red-500">
					<XCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		case "DEAD_LETTER":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-orange-500 text-orange-500"
				>
					<AlertCircle className="h-3 w-3" />
					Dead Letter
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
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

	const metrics = metricsData?.metrics;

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
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<ListChecks className="h-5 w-5" />
								No Queues
							</CardTitle>
							<CardDescription>
								{selectedProject
									? `The project "${selectedProject.name}" does not have any queue bindings.`
									: "No queues found in this organization."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								To use queues, add queue bindings in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`queue:
  TASKS: my-task-queue
  NOTIFICATIONS: notification-queue`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This creates two queue bindings:{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.TASKS
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.NOTIFICATIONS
								</code>
								. Queues are automatically created when first deployed.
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
						{/* Metrics Cards */}
						<div className="grid gap-4 md:grid-cols-5">
							<Card>
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-sm font-medium">Pending</CardTitle>
									<Clock className="h-4 w-4 text-muted-foreground" />
								</CardHeader>
								<CardContent>
									<div className="text-2xl font-bold">
										{metricsLoading ? (
											<Loader2 className="h-5 w-5 animate-spin" />
										) : (
											(metrics?.pending ?? 0)
										)}
									</div>
								</CardContent>
							</Card>
							<Card>
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-sm font-medium">
										Processing
									</CardTitle>
									<Loader2 className="h-4 w-4 text-muted-foreground" />
								</CardHeader>
								<CardContent>
									<div className="text-2xl font-bold">
										{metricsLoading ? (
											<Loader2 className="h-5 w-5 animate-spin" />
										) : (
											(metrics?.processing ?? 0)
										)}
									</div>
								</CardContent>
							</Card>
							<Card>
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-sm font-medium">
										Acknowledged
									</CardTitle>
									<CheckCircle2 className="h-4 w-4 text-green-500" />
								</CardHeader>
								<CardContent>
									<div className="text-2xl font-bold">
										{metricsLoading ? (
											<Loader2 className="h-5 w-5 animate-spin" />
										) : (
											(metrics?.acknowledged ?? 0)
										)}
									</div>
								</CardContent>
							</Card>
							<Card>
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-sm font-medium">Failed</CardTitle>
									<XCircle className="h-4 w-4 text-red-500" />
								</CardHeader>
								<CardContent>
									<div className="text-2xl font-bold">
										{metricsLoading ? (
											<Loader2 className="h-5 w-5 animate-spin" />
										) : (
											(metrics?.failed ?? 0)
										)}
									</div>
								</CardContent>
							</Card>
							<Card>
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-sm font-medium">
										Dead Letter
									</CardTitle>
									<MailWarning className="h-4 w-4 text-orange-500" />
								</CardHeader>
								<CardContent>
									<div className="text-2xl font-bold">
										{metricsLoading ? (
											<Loader2 className="h-5 w-5 animate-spin" />
										) : (
											(metrics?.deadLetter ?? 0)
										)}
									</div>
								</CardContent>
							</Card>
						</div>

						{/* Recent Messages */}
						<Card>
							<CardHeader>
								<CardTitle>Recent Messages</CardTitle>
								<CardDescription>
									Latest messages in this queue (auto-refreshes every 5 seconds)
								</CardDescription>
							</CardHeader>
							<CardContent>
								{messagesLoading ? (
									<div className="flex items-center justify-center py-8">
										<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
									</div>
								) : messagesData?.messages?.length === 0 ? (
									<div className="flex items-center justify-center py-8 text-muted-foreground">
										No messages in this queue
									</div>
								) : (
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>ID</TableHead>
												<TableHead>Status</TableHead>
												<TableHead>Payload</TableHead>
												<TableHead>Attempt</TableHead>
												<TableHead>Created</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{messagesData?.messages?.map((message) => (
												<TableRow key={message.id}>
													<TableCell className="font-mono text-xs">
														{message.id.slice(0, 8)}...
													</TableCell>
													<TableCell>
														<StatusBadge status={message.status} />
													</TableCell>
													<TableCell className="max-w-[200px] truncate font-mono text-xs">
														{JSON.stringify(message.payload)}
													</TableCell>
													<TableCell>{message.attempt}</TableCell>
													<TableCell className="text-xs text-muted-foreground">
														{new Date(message.createdAt).toLocaleString()}
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								)}
							</CardContent>
						</Card>
					</>
				)}
			</div>
		</div>
	);
}
