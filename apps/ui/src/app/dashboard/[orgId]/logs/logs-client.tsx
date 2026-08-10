"use client";

import { ScrollText } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useState, useCallback } from "react";

import {
	LogsViewer,
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
	type SummaryField,
} from "@/components/logs-viewer";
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
	Tabs,
	TabsList,
	TabsTrigger,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];

type LogType = "live" | "request" | "build";
type TimeRange =
	| "30s"
	| "1m"
	| "2m"
	| "5m"
	| "30m"
	| "1h"
	| "4h"
	| "12h"
	| "24h"
	| "7d"
	| "30d";
type LogLevel = "log" | "warn" | "error" | "info" | "debug" | "trace";
type BuildLogLevel = "info" | "error" | "warning";

interface Project {
	id: string;
	name: string;
	latestDeploymentId?: string | null;
}

interface Deployment {
	id: string;
	projectId: string;
	commitSha: string;
	commitMessage?: string | null;
	createdAt: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
}

export function OrganizationLogsClient({ orgId, initialProjectsData }: Props) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");

	const [logType, setLogType] = useState<LogType>("live");
	const [timeRange, setTimeRange] = useState<TimeRange | undefined>(undefined);
	const [selectedDeployment, setSelectedDeployment] = useState<string>("");
	const [logLevel, setLogLevel] = useState<
		LogLevel | BuildLogLevel | undefined
	>(undefined);
	const [liveLogsEnabled, setLiveLogsEnabled] = useState(true);

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			if (projectId) {
				params.set("project", projectId);
			} else {
				params.delete("project");
			}
			// Reset deployment when project changes
			setSelectedDeployment("");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	// Fetch projects for the organization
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
		() => (projectsData?.projects as Project[]) ?? [],
		[projectsData?.projects],
	);

	// Derive selected project ID from URL or default to first project
	const selectedProjectId = useMemo(() => {
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return projects[0]?.id ?? null;
	}, [projects, projectIdParam]);

	const selectedProject = projects.find((p) => p.id === selectedProjectId);

	// Fetch deployments for the selected project
	const { data: deploymentsData } = api.useQuery(
		"get",
		"/deployments",
		{
			params: {
				query: {
					limit: "50",
				},
			},
		},
		{
			refetchInterval: 5000,
			enabled: !!selectedProjectId,
		},
	);

	const projectDeployments = useMemo(
		() =>
			(deploymentsData?.deployments as Deployment[])?.filter(
				(d) => d.projectId === selectedProjectId,
			) ?? [],
		[deploymentsData?.deployments, selectedProjectId],
	);

	const effectiveDeploymentId =
		(selectedDeployment || selectedProject?.latestDeploymentId) ?? undefined;

	// Live logs query
	const { data: liveLogsData, isLoading: liveLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/live-logs",
		{
			params: {
				path: {
					id: selectedProjectId ?? "",
				},
				query: {
					timeRange,
					deploymentId: effectiveDeploymentId,
					level: logType === "live" ? (logLevel as LogLevel) : undefined,
					limit: "100",
				},
			},
		},
		{
			refetchInterval: liveLogsEnabled ? 5000 : false,
			enabled: logType === "live" && !!selectedProjectId,
		},
	);

	// Request logs query
	const { data: requestLogsData, isLoading: requestLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/request-logs",
		{
			params: {
				path: {
					id: selectedProjectId ?? "",
				},
				query: {
					timeRange,
					deploymentId: effectiveDeploymentId,
					limit: "100",
				},
			},
		},
		{
			refetchInterval: liveLogsEnabled ? 5000 : false,
			enabled: logType === "request" && !!selectedProjectId,
		},
	);

	// Build logs query
	const { data: buildLogsData, isLoading: buildLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/build-logs",
		{
			params: {
				path: {
					id: selectedProjectId ?? "",
				},
				query: {
					deploymentId: effectiveDeploymentId,
					level: logType === "build" ? (logLevel as BuildLogLevel) : undefined,
					limit: "100",
				},
			},
		},
		{
			refetchInterval: liveLogsEnabled && logType === "build" ? 5000 : false,
			enabled: logType === "build" && !!selectedProjectId,
		},
	);

	const getCurrentLogs = () => {
		switch (logType) {
			case "live":
				return liveLogsData?.logs ?? [];
			case "request":
				return requestLogsData?.logs ?? [];
			case "build":
				return buildLogsData?.logs ?? [];
		}
	};

	const getCurrentLoading = () => {
		switch (logType) {
			case "live":
				return liveLogsLoading;
			case "request":
				return requestLogsLoading;
			case "build":
				return buildLogsLoading;
		}
	};

	const getEmptyMessage = () => {
		if (!selectedProjectId) {
			return "Select a project to view logs.";
		}
		switch (logType) {
			case "live":
				return "No runtime logs yet. Logs will appear here when the deployment is accessed.";
			case "request":
				return "No requests yet. Requests will appear here when the deployment is accessed.";
			case "build":
				return "No build logs yet. Logs will appear here during deployments.";
		}
	};

	const summaryFields = useMemo((): SummaryField[] => {
		switch (logType) {
			case "live":
				return [requestUrlField];
			case "request":
				return [httpStatusField, httpMethodField];
			case "build":
				return [buildCommandField];
		}
	}, [logType]);

	const getDeploymentDisplay = (deploymentId: string) => {
		const deployment = projectDeployments?.find((d) => d.id === deploymentId);
		if (!deployment) {
			return deploymentId;
		}

		const shortSha = deployment.commitSha.substring(0, 7);
		const message = deployment.commitMessage
			? deployment.commitMessage.split("\n")[0].substring(0, 50)
			: "No message";
		const date = new Date(deployment.createdAt).toLocaleDateString();

		return `${shortSha} - ${message} (${date})`;
	};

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
					<div className="flex items-center gap-4">
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? ""}
								onValueChange={updateProjectQueryParam}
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
						<label className="flex items-center gap-2 text-sm">
							<input
								type="checkbox"
								checked={liveLogsEnabled}
								onChange={(e) => {
									setLiveLogsEnabled(e.target.checked);
								}}
								className="rounded"
							/>
							Live updates
						</label>
					</div>
				</div>

				{selectedProjectId && (
					<div className="space-y-4">
						<Tabs
							value={logType}
							onValueChange={(value) => {
								setLogType(value as LogType);
							}}
						>
							<TabsList>
								<TabsTrigger value="live">Runtime Logs</TabsTrigger>
								<TabsTrigger value="request">Request Logs</TabsTrigger>
								<TabsTrigger value="build">Build Logs</TabsTrigger>
							</TabsList>
						</Tabs>

						<div className="flex flex-wrap gap-3 items-center bg-card border rounded-lg p-4">
							<div className="flex flex-col gap-1">
								<label className="text-xs text-muted-foreground">
									Deployment
								</label>
								<select
									value={selectedDeployment}
									onChange={(e) => {
										setSelectedDeployment(e.target.value);
									}}
									className="text-sm border rounded px-3 py-1.5 bg-background min-w-[300px]"
								>
									<option value="">
										Latest (
										{selectedProject?.latestDeploymentId
											? getDeploymentDisplay(selectedProject.latestDeploymentId)
											: "None"}
										)
									</option>
									{projectDeployments?.map((deployment) => (
										<option key={deployment.id} value={deployment.id}>
											{getDeploymentDisplay(deployment.id)}
										</option>
									))}
								</select>
							</div>

							{(logType === "live" || logType === "request") && (
								<div className="flex flex-col gap-1">
									<label className="text-xs text-muted-foreground">
										Time Range
									</label>
									<select
										value={timeRange ?? ""}
										onChange={(e) => {
											setTimeRange((e.target.value as TimeRange) || undefined);
										}}
										className="text-sm border rounded px-3 py-1.5 bg-background"
									>
										<option value="">Last 100 logs</option>
										<option value="30s">Last 30 seconds</option>
										<option value="1m">Last 1 minute</option>
										<option value="2m">Last 2 minutes</option>
										<option value="5m">Last 5 minutes</option>
										<option value="30m">Last 30 minutes</option>
										<option value="1h">Last 1 hour</option>
										<option value="4h">Last 4 hours</option>
										<option value="12h">Last 12 hours</option>
										<option value="24h">Last 24 hours</option>
										<option value="7d">Last 7 days</option>
										<option value="30d">Last 30 days</option>
									</select>
								</div>
							)}

							{logType === "live" && (
								<div className="flex flex-col gap-1">
									<label className="text-xs text-muted-foreground">
										Log Level
									</label>
									<select
										value={logLevel ?? ""}
										onChange={(e) => {
											setLogLevel((e.target.value as LogLevel) || undefined);
										}}
										className="text-sm border rounded px-3 py-1.5 bg-background"
									>
										<option value="">All levels</option>
										<option value="log">Log</option>
										<option value="info">Info</option>
										<option value="warn">Warn</option>
										<option value="error">Error</option>
										<option value="debug">Debug</option>
										<option value="trace">Trace</option>
									</select>
								</div>
							)}

							{logType === "build" && (
								<div className="flex flex-col gap-1">
									<label className="text-xs text-muted-foreground">
										Log Level
									</label>
									<select
										value={logLevel ?? ""}
										onChange={(e) => {
											setLogLevel(
												(e.target.value as BuildLogLevel) || undefined,
											);
										}}
										className="text-sm border rounded px-3 py-1.5 bg-background"
									>
										<option value="">All levels</option>
										<option value="info">Info</option>
										<option value="warning">Warning</option>
										<option value="error">Error</option>
									</select>
								</div>
							)}
						</div>

						<LogsViewer
							logs={getCurrentLogs()}
							isLoading={getCurrentLoading()}
							autoScroll={liveLogsEnabled}
							emptyMessage={getEmptyMessage()}
							className="max-h-[600px]"
							parseAnsi={logType === "build"}
							summaryFields={summaryFields}
							showWallTime={logType === "request"}
						/>
					</div>
				)}
			</div>
		</div>
	);
}
