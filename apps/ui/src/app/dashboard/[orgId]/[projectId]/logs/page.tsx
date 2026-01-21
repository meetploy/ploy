"use client";

import { useParams } from "next/navigation";
import { useMemo, useState } from "react";

import {
	LogsViewer,
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
	type SummaryField,
} from "@/components/logs-viewer";
import { Button } from "@/lib/components/button";
import { useApi } from "@/lib/fetch-client";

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
type LogLevel = "log" | "warn" | "error" | "info" | "debug";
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
		selectedDeployment || projectData?.project.latestDeploymentId || undefined;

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

	const getCurrentLogs = () => {
		switch (logType) {
			case "live":
				return liveLogsData?.logs || [];
			case "request":
				return requestLogsData?.logs || [];
			case "build":
				return buildLogsData?.logs || [];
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

	const getCurrentTotal = () => {
		switch (logType) {
			case "live":
				return liveLogsData?.total || 0;
			case "request":
				return requestLogsData?.total || 0;
			case "build":
				return buildLogsData?.total || 0;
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

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between mb-4">
				<h1 className="text-2xl font-bold">Logs</h1>
				<div className="flex items-center gap-2">
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={liveLogsEnabled}
							onChange={(e) => setLiveLogsEnabled(e.target.checked)}
							className="rounded"
						/>
						Live updates
					</label>
				</div>
			</div>

			<div className="space-y-4">
				<div className="flex flex-wrap gap-4">
					<div className="flex gap-2">
						<Button
							variant={logType === "live" ? "default" : "outline"}
							size="sm"
							onClick={() => setLogType("live")}
						>
							Runtime Logs
						</Button>
						<Button
							variant={logType === "request" ? "default" : "outline"}
							size="sm"
							onClick={() => setLogType("request")}
						>
							Request Logs
						</Button>
						<Button
							variant={logType === "build" ? "default" : "outline"}
							size="sm"
							onClick={() => setLogType("build")}
						>
							Build Logs
						</Button>
					</div>
				</div>

				<div className="flex flex-wrap gap-3 items-center bg-card border rounded-lg p-4">
					<div className="flex flex-col gap-1">
						<label className="text-xs text-muted-foreground">Deployment</label>
						<select
							value={selectedDeployment}
							onChange={(e) => setSelectedDeployment(e.target.value)}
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
								value={timeRange || ""}
								onChange={(e) =>
									setTimeRange((e.target.value as TimeRange) || undefined)
								}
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
								value={logLevel || ""}
								onChange={(e) =>
									setLogLevel((e.target.value as LogLevel) || undefined)
								}
								className="text-sm border rounded px-3 py-1.5 bg-background"
							>
								<option value="">All levels</option>
								<option value="log">Log</option>
								<option value="info">Info</option>
								<option value="warn">Warn</option>
								<option value="error">Error</option>
								<option value="debug">Debug</option>
							</select>
						</div>
					)}

					{logType === "build" && (
						<div className="flex flex-col gap-1">
							<label className="text-xs text-muted-foreground">Log Level</label>
							<select
								value={logLevel || ""}
								onChange={(e) =>
									setLogLevel((e.target.value as BuildLogLevel) || undefined)
								}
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

				<div className="border rounded-lg p-4 bg-card">
					<div className="flex items-center justify-between mb-3">
						<h2 className="text-lg font-semibold">
							{logType === "live" && "Runtime Logs"}
							{logType === "request" && "Request Logs"}
							{logType === "build" && "Build Logs"} ({getCurrentTotal()})
						</h2>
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
			</div>
		</div>
	);
}
