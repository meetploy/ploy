"use client";

import { useCallback, useMemo } from "react";

import {
	LogsViewer,
	httpMethodField,
	httpStatusField,
	makeTraceIdField,
	requestUrlField,
	type LogEntry,
	type SummaryField,
} from "@/components/logs-viewer";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { OFF_FOR_PROJECT } from "@/components/request-logs/request-logs-off-notice";
import {
	useLogsQueryParams,
	type LogSource,
	type LogTimeRange,
	type RuntimeLogLevel,
} from "@/hooks/use-logs-query-params";
import { useApi } from "@/lib/fetch-client";

import { Tabs, TabsList, TabsTrigger } from "@meetploy/storybook";

const EMPTY_MESSAGES: Record<LogSource, string> = {
	all: "No logs yet. Runtime logs and requests will appear here when the deployment is accessed.",
	runtime:
		"No runtime logs yet. Logs will appear here when the deployment is accessed.",
	request:
		"No requests yet. Requests will appear here when the deployment is accessed.",
};

function logTime(log: LogEntry): number {
	const value = log.timestamp ?? log.createdAt;
	return value ? new Date(value).getTime() : 0;
}

/**
 * Runtime and request logs for one project. Every filter lives in the URL
 * (see useLogsQueryParams), so a refresh keeps the same view.
 */
export function ProjectLogs({ projectId }: { projectId: string }) {
	const api = useApi();
	const {
		source,
		setSource,
		timeRange,
		setTimeRange,
		deploymentId,
		setDeploymentId,
		level,
		setLevel,
		liveUpdates,
		setLiveUpdates,
		traceId,
		setTraceId,
		cause,
		setCause,
	} = useLogsQueryParams();

	const { data: projectData } = api.useQuery(
		"get",
		"/projects/{id}",
		{ params: { path: { id: projectId } } },
		{ refetchInterval: 5000 },
	);

	const { data: deploymentsData } = api.useQuery(
		"get",
		"/deployments",
		{ params: { query: { limit: "50" } } },
		{ refetchInterval: 5000 },
	);

	const project = projectData?.project;
	const off = project?.requestLogs === "off";
	const latestDeploymentId = project?.latestDeploymentId;
	const projectDeployments = deploymentsData?.deployments.filter(
		(d) => d.projectId === projectId,
	);
	const effectiveDeploymentId =
		(deploymentId || latestDeploymentId) ?? undefined;
	const refetchInterval = liveUpdates ? 5000 : false;

	const { data: runtimeLogsData, isLoading: runtimeLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/live-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					timeRange,
					deploymentId: effectiveDeploymentId,
					level,
					limit: "100",
					traceId,
				},
			},
		},
		{ refetchInterval, enabled: source !== "request" },
	);

	const { data: requestLogsData, isLoading: requestLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/request-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					timeRange,
					deploymentId: effectiveDeploymentId,
					limit: "100",
					traceId,
				},
			},
		},
		{ refetchInterval, enabled: source !== "runtime" },
	);

	const logs = useMemo((): LogEntry[] => {
		const runtimeLogs: LogEntry[] =
			source === "request" ? [] : (runtimeLogsData?.logs ?? []);
		const requestLogs: LogEntry[] =
			source === "runtime" ? [] : (requestLogsData?.logs ?? []);
		if (source !== "all") {
			return [...runtimeLogs, ...requestLogs];
		}
		return [...runtimeLogs, ...requestLogs].sort(
			(a, b) => logTime(a) - logTime(b),
		);
	}, [source, runtimeLogsData?.logs, requestLogsData?.logs]);

	const isLoading =
		(source !== "request" && runtimeLogsLoading) ||
		(source !== "runtime" && requestLogsLoading);

	const handleTraceIdClick = useCallback(
		(clicked: string) => {
			setTraceId(traceId === clicked ? undefined : clicked);
		},
		[traceId, setTraceId],
	);

	const summaryFields = useMemo((): SummaryField[] => {
		const traceIdField = makeTraceIdField(handleTraceIdClick);
		switch (source) {
			case "all":
				return [
					httpStatusField,
					httpMethodField,
					requestUrlField,
					traceIdField,
				];
			case "runtime":
				return [requestUrlField, traceIdField];
			case "request":
				return [httpStatusField, httpMethodField, traceIdField];
		}
	}, [source, handleTraceIdClick]);

	const getDeploymentDisplay = (id: string) => {
		const deployment = projectDeployments?.find((d) => d.id === id);
		if (!deployment) {
			return id;
		}

		const shortSha = deployment.commitSha.substring(0, 7);
		const message = deployment.commitMessage
			? deployment.commitMessage.split("\n")[0].substring(0, 50)
			: "No message";
		const date = new Date(deployment.createdAt).toLocaleDateString();

		return `${shortSha} - ${message} (${date})`;
	};

	const emptyMessage = off
		? source === "request"
			? OFF_FOR_PROJECT
			: EMPTY_MESSAGES.runtime
		: EMPTY_MESSAGES[source];

	return (
		<div className="space-y-4">
			<RequestLogsOffNote place="logs" project={project ?? null} />
			<Tabs
				value={source}
				onValueChange={(value) => {
					setSource(value as LogSource);
				}}
			>
				<TabsList>
					<TabsTrigger value="all">All Logs</TabsTrigger>
					<TabsTrigger value="runtime">Runtime Logs</TabsTrigger>
					<TabsTrigger value="request">Request Logs</TabsTrigger>
				</TabsList>
			</Tabs>

			<div className="flex flex-wrap gap-3 items-center bg-card border rounded-lg p-4">
				<div className="flex flex-col gap-1">
					<label className="text-xs text-muted-foreground">Deployment</label>
					<select
						value={deploymentId}
						onChange={(e) => {
							setDeploymentId(e.target.value);
						}}
						className="text-sm border rounded px-3 py-1.5 bg-background min-w-[300px]"
					>
						<option value="">
							Latest (
							{latestDeploymentId
								? getDeploymentDisplay(latestDeploymentId)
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

				<div className="flex flex-col gap-1">
					<label className="text-xs text-muted-foreground">Time Range</label>
					<select
						value={timeRange ?? ""}
						onChange={(e) => {
							setTimeRange((e.target.value as LogTimeRange) || undefined);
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

				{source !== "request" && (
					<div className="flex flex-col gap-1">
						<label className="text-xs text-muted-foreground">
							Runtime Log Level
						</label>
						<select
							value={level ?? ""}
							onChange={(e) => {
								setLevel((e.target.value as RuntimeLogLevel) || undefined);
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

				<label className="ml-auto flex items-center gap-2 text-sm">
					<input
						type="checkbox"
						checked={liveUpdates}
						onChange={(e) => {
							setLiveUpdates(e.target.checked);
						}}
						className="rounded"
					/>
					Live updates
				</label>
			</div>

			{traceId && (
				<div className="flex items-center gap-2 px-4 py-2 bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800 rounded-lg text-sm">
					<span className="text-purple-700 dark:text-purple-300 font-mono text-xs">
						Trace: {traceId}
					</span>
					<span className="text-purple-500 dark:text-purple-400 text-xs">
						— only logs and requests from this trace are shown
					</span>
					<button
						type="button"
						onClick={() => {
							setTraceId(undefined);
						}}
						className="ml-auto text-purple-600 dark:text-purple-400 hover:text-purple-800 dark:hover:text-purple-200 font-medium text-xs"
					>
						Clear
					</button>
				</div>
			)}

			<LogsViewer
				logs={logs}
				isLoading={isLoading}
				autoScroll={liveUpdates}
				emptyMessage={emptyMessage}
				className="max-h-[600px]"
				summaryFields={summaryFields}
				showTimings={source !== "runtime"}
				attributionFilter={cause}
				onAttributionFilterChange={setCause}
			/>
		</div>
	);
}
