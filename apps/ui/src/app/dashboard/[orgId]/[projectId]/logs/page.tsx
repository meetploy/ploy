"use client";

import { useParams } from "next/navigation";
import { useMemo, useState, useCallback } from "react";

import {
	LogsViewer,
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
	makeTraceIdField,
	type SummaryField,
} from "@/components/logs-viewer";
import { useApi } from "@/lib/fetch-client";

import { Tabs, TabsList, TabsTrigger } from "@meetploy/storybook";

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

export default function LogsPage() {
	const params = useParams();
	const api = useApi();
	const projectId = params.projectId as string;

	const [logType, setLogType] = useState<LogType>("live");
	const [timeRange, setTimeRange] = useState<TimeRange | undefined>(undefined);
	const [selectedDeployment, setSelectedDeployment] = useState<string>("");
	const [logLevel, setLogLevel] = useState<
		LogLevel | BuildLogLevel | undefined
	>(undefined);
	const [liveLogsEnabled, setLiveLogsEnabled] = useState(true);
	const [traceIdFilter, setTraceIdFilter] = useState<string | undefined>(
		undefined,
	);

	const { data: projectData } = api.useQuery(
		"get",
		"/projects/{id}",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
		{
			refetchInterval: 5000,
		},
	);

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
		},
	);

	const projectDeployments = deploymentsData?.deployments.filter(
		(d) => d.projectId === projectId,
	);

	const effectiveDeploymentId =
		(selectedDeployment || projectData?.project.latestDeploymentId) ??
		undefined;

	const { data: liveLogsData, isLoading: liveLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/live-logs",
		{
			params: {
				path: {
					id: projectId,
				},
				query: {
					timeRange,
					deploymentId: effectiveDeploymentId,
					level: logType === "live" ? (logLevel as LogLevel) : undefined,
					limit: "100",
					traceId: traceIdFilter,
				},
			},
		},
		{
			refetchInterval: liveLogsEnabled ? 5000 : false,
			enabled: logType === "live",
		},
	);

	const { data: requestLogsData, isLoading: requestLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/request-logs",
		{
			params: {
				path: {
					id: projectId,
				},
				query: {
					timeRange,
					deploymentId: effectiveDeploymentId,
					limit: "100",
					traceId: traceIdFilter,
				},
			},
		},
		{
			refetchInterval: liveLogsEnabled ? 5000 : false,
			enabled: logType === "request",
		},
	);

	const { data: buildLogsData, isLoading: buildLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/build-logs",
		{
			params: {
				path: {
					id: projectId,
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
			enabled: logType === "build",
		},
	);

	const handleTraceIdClick = useCallback((traceId: string) => {
		setTraceIdFilter((prev) => (prev === traceId ? undefined : traceId));
	}, []);

	const clearTraceIdFilter = useCallback(() => {
		setTraceIdFilter(undefined);
	}, []);

	const traceIdField = useMemo(
		() => makeTraceIdField(handleTraceIdClick),
		[handleTraceIdClick],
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

	const _getCurrentTotal = () => {
		switch (logType) {
			case "live":
				return liveLogsData?.total ?? 0;
			case "request":
				return requestLogsData?.total ?? 0;
			case "build":
				return buildLogsData?.total ?? 0;
		}
	};

	const getEmptyMessage = () => {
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
				return [requestUrlField, traceIdField];
			case "request":
				return [httpStatusField, httpMethodField, traceIdField];
			case "build":
				return [buildCommandField];
		}
	}, [logType, traceIdField]);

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

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between mb-4">
				<h1 className="text-2xl font-bold">Logs</h1>
				<div className="flex items-center gap-2">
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
						<label className="text-xs text-muted-foreground">Deployment</label>
						<select
							value={selectedDeployment}
							onChange={(e) => {
								setSelectedDeployment(e.target.value);
							}}
							className="text-sm border rounded px-3 py-1.5 bg-background min-w-[300px]"
						>
							<option value="">
								Latest (
								{projectData?.project.latestDeploymentId
									? getDeploymentDisplay(projectData.project.latestDeploymentId)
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
							<label className="text-xs text-muted-foreground">Log Level</label>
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
							<label className="text-xs text-muted-foreground">Log Level</label>
							<select
								value={logLevel ?? ""}
								onChange={(e) => {
									setLogLevel((e.target.value as BuildLogLevel) || undefined);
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

				{traceIdFilter && (
					<div className="flex items-center gap-2 px-4 py-2 bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800 rounded-lg text-sm">
						<span className="text-purple-700 dark:text-purple-300 font-mono text-xs">
							Trace: {traceIdFilter}
						</span>
						<span className="text-purple-500 dark:text-purple-400 text-xs">
							— switch tabs to cross-reference live and request logs for this
							trace
						</span>
						<button
							type="button"
							onClick={clearTraceIdFilter}
							className="ml-auto text-purple-600 dark:text-purple-400 hover:text-purple-800 dark:hover:text-purple-200 font-medium text-xs"
						>
							Clear
						</button>
					</div>
				)}

				<LogsViewer
					logs={getCurrentLogs()}
					isLoading={getCurrentLoading()}
					autoScroll={liveLogsEnabled}
					emptyMessage={getEmptyMessage()}
					className="max-h-[600px]"
					parseAnsi={logType === "build"}
					summaryFields={summaryFields}
					showWallTime={logType === "request"}
					filterToWorkerLogsByDefault={logType === "live"}
				/>
			</div>
		</div>
	);
}
