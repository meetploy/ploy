"use client";

import { formatDuration, intervalToDuration } from "date-fns";
import { ArrowLeft, ExternalLink, RotateCw } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

import { AnsiText } from "@/components/ansi-text";
import { Button } from "@/lib/components/button";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

const LOG_LEVELS = {
	DEBUG: 0,
	LOG: 0,
	INFO: 10,
	WARN: 20,
	ERROR: 30,
} as const;

function getLogLevelName(level: number): string {
	if (level >= LOG_LEVELS.ERROR) {
		return "ERROR";
	}
	if (level >= LOG_LEVELS.WARN) {
		return "WARN";
	}
	if (level >= LOG_LEVELS.INFO) {
		return "INFO";
	}
	return "LOG";
}

function getLogLevelColor(level: number): string {
	if (level >= LOG_LEVELS.ERROR) {
		return "text-red-400";
	}
	if (level >= LOG_LEVELS.WARN) {
		return "text-yellow-400";
	}
	if (level >= LOG_LEVELS.INFO) {
		return "text-blue-400";
	}
	return "text-gray-300";
}

const getStatusDisplay = (status: string) => {
	switch (status) {
		case "success":
			return {
				color: "text-green-600 dark:text-green-400",
				bgColor: "bg-green-50 dark:bg-green-950",
				label: "Success",
				icon: "✓",
			};
		case "failure":
			return {
				color: "text-red-600 dark:text-red-400",
				bgColor: "bg-red-50 dark:bg-red-950",
				label: "Failed",
				icon: "✗",
			};
		case "pending":
		case "syncing":
		case "building":
		case "uploading":
			return {
				color: "text-yellow-600 dark:text-yellow-400",
				bgColor: "bg-yellow-50 dark:bg-yellow-950",
				label: "In Progress",
				icon: "⟳",
			};
		default:
			return {
				color: "text-muted-foreground",
				bgColor: "bg-muted",
				label: status,
				icon: "•",
			};
	}
};

export default function DeploymentDetailPage() {
	const params = useParams();
	const api = useApi();
	const router = useRouter();
	const config = useAppConfig();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const deploymentId = params.deploymentId as string;
	const [isRetrying, setIsRetrying] = useState(false);
	const logsContainerRef = useRef<HTMLDivElement>(null);

	// Live logs state
	const [logMode, setLogMode] = useState<"live" | "historical">("live");
	const [timeRange, setTimeRange] = useState<string>("30m");

	// Time range options
	const timeRanges = [
		{ value: "30s", label: "30 seconds" },
		{ value: "1m", label: "1 minute" },
		{ value: "5m", label: "5 minutes" },
		{ value: "30m", label: "30 minutes" },
		{ value: "1h", label: "1 hour" },
		{ value: "4h", label: "4 hours" },
		{ value: "1d", label: "1 day" },
		{ value: "7d", label: "7 days" },
		{ value: "30d", label: "30 days" },
	];

	// Calculate timestamp for time range filter (memoized to prevent infinite loops)
	const sinceTimestamp = useMemo(() => {
		if (logMode !== "historical") {
			return undefined;
		}

		const now = new Date();
		const duration =
			{
				"30s": 30 * 1000,
				"1m": 60 * 1000,
				"5m": 5 * 60 * 1000,
				"30m": 30 * 60 * 1000,
				"1h": 60 * 60 * 1000,
				"4h": 4 * 60 * 60 * 1000,
				"1d": 24 * 60 * 60 * 1000,
				"7d": 7 * 24 * 60 * 60 * 1000,
				"30d": 30 * 24 * 60 * 60 * 1000,
			}[timeRange] || 30 * 60 * 1000;

		return new Date(now.getTime() - duration).toISOString();
	}, [logMode, timeRange]);

	// Fetch deployment with auto-refresh only when in progress
	const { data, isLoading } = api.useQuery(
		"get",
		"/deployments/{deploymentId}",
		{
			params: {
				path: {
					deploymentId,
				},
			},
		},
		{
			refetchInterval: (query) => {
				const status = query.state.data?.deployment.status;
				const isInProgress =
					status === "pending" ||
					status === "syncing" ||
					status === "building" ||
					status === "uploading";
				return isInProgress ? 1000 : false;
			},
		},
	);

	const isInProgress =
		data?.deployment.status === "pending" ||
		data?.deployment.status === "syncing" ||
		data?.deployment.status === "building" ||
		data?.deployment.status === "uploading";

	const [activeTab, setActiveTab] = useState<"build" | "live">("build");

	// Fetch deployment logs - refresh every 1s only if in progress
	const { data: logsData, isLoading: logsLoading } = api.useQuery(
		"get",
		"/deployments/{deploymentId}/logs",
		{
			params: {
				path: {
					deploymentId,
				},
			},
		},
		{
			refetchInterval: isInProgress ? 1000 : false,
		},
	);

	// Fetch live logs - refresh based on mode
	const { data: liveLogsData, isLoading: liveLogsLoading } = api.useQuery(
		"get",
		"/deployments/{deploymentId}/live-logs",
		{
			params: {
				path: {
					deploymentId,
				},
				query: {
					since: sinceTimestamp,
				},
			},
		},
		{
			refetchInterval: logMode === "live" ? 2000 : false,
			enabled: activeTab === "live",
		},
	);

	const retryMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/retry",
	);

	useEffect(() => {
		if (logsContainerRef.current && logsData?.logs.length) {
			logsContainerRef.current.scrollTop =
				logsContainerRef.current.scrollHeight;
		}
	}, [logsData?.logs]);

	const handleRetry = async () => {
		setIsRetrying(true);

		try {
			const result = await retryMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
			});

			// Navigate to the new deployment
			router.push(
				`/dashboard/${orgId}/${projectId}/deployments/${result.newDeploymentId}`,
			);
		} catch (error) {
			console.error("Failed to retry deployment:", error);
			setIsRetrying(false);
		}
	};

	if (isLoading) {
		return (
			<div className="space-y-6">
				<div className="flex items-center gap-4 mb-4">
					<Button asChild variant="outline" size="sm">
						<Link href={`/dashboard/${orgId}/${projectId}/deployments`}>
							<ArrowLeft className="mr-2 h-4 w-4" />
							Back to Deployments
						</Link>
					</Button>
					<h1 className="text-2xl font-bold">Build Details</h1>
				</div>
				<div className="text-sm text-muted-foreground">Loading...</div>
			</div>
		);
	}

	if (!data) {
		return (
			<div className="space-y-6">
				<div className="flex items-center gap-4 mb-4">
					<Button asChild variant="outline" size="sm">
						<Link href={`/dashboard/${orgId}/${projectId}/deployments`}>
							<ArrowLeft className="mr-2 h-4 w-4" />
							Back to Deployments
						</Link>
					</Button>
					<h1 className="text-2xl font-bold">Build Details</h1>
				</div>
				<div className="text-sm text-red-600 dark:text-red-400">
					Failed to load deployment details. Please try again later.
				</div>
			</div>
		);
	}

	const { deployment } = data;
	const statusDisplay = getStatusDisplay(deployment.status);
	const canRetry =
		deployment.status === "failure" || deployment.status === "success";

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between mb-4">
				<div className="flex items-center gap-4">
					<Button asChild variant="outline" size="sm">
						<Link href={`/dashboard/${orgId}/${projectId}/deployments`}>
							<ArrowLeft className="mr-2 h-4 w-4" />
							Back to Deployments
						</Link>
					</Button>
					<h1 className="text-2xl font-bold">Build Details</h1>
				</div>
				{canRetry && (
					<Button
						variant="default"
						size="sm"
						disabled={isRetrying}
						onClick={handleRetry}
					>
						<RotateCw
							className={`mr-2 h-4 w-4 ${isRetrying ? "animate-spin" : ""}`}
						/>
						Retry Deployment
					</Button>
				)}
			</div>

			<div className="rounded-lg border bg-card p-8">
				<div className="flex items-start justify-between mb-6">
					<div>
						<p className="text-sm text-muted-foreground">
							Project:{" "}
							<span className="font-medium">{deployment.project.name}</span>
						</p>
						{deployment.repository && (
							<p className="text-sm text-muted-foreground mt-1">
								Repository:{" "}
								<span className="font-medium">
									{deployment.repository.fullName}
								</span>
							</p>
						)}
					</div>
					<div
						className={`flex items-center gap-2 px-4 py-2 rounded-full ${statusDisplay.color} ${statusDisplay.bgColor}`}
					>
						<span className="text-lg">{statusDisplay.icon}</span>
						<span className="font-semibold">{statusDisplay.label}</span>
					</div>
				</div>

				<div className="space-y-6">
					{/* Commit Information */}
					<div className="border-t pt-4">
						<h2 className="text-lg font-semibold mb-3">Commit Information</h2>
						<div className="bg-muted rounded-lg p-4 space-y-2">
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">
									Commit SHA:
								</span>
								<span className="text-sm font-mono">
									{deployment.commitSha.substring(0, 7)}
								</span>
							</div>
							{deployment.commitMessage && (
								<div className="flex justify-between">
									<span className="text-sm text-muted-foreground">
										Message:
									</span>
									<span className="text-sm">{deployment.commitMessage}</span>
								</div>
							)}
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">Started:</span>
								<span className="text-sm">
									{deployment.startedAt
										? new Date(deployment.startedAt).toLocaleString()
										: "N/A"}
								</span>
							</div>
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">Created:</span>
								<span className="text-sm">
									{new Date(deployment.createdAt).toLocaleString()}
								</span>
							</div>
							{deployment.completedAt && (
								<div className="flex justify-between">
									<span className="text-sm text-muted-foreground">
										Completed:
									</span>
									<span className="text-sm">
										{new Date(deployment.completedAt).toLocaleString()}
									</span>
								</div>
							)}
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">Duration:</span>
								<span className="text-sm">
									{deployment.completedAt && deployment.createdAt
										? formatDuration(
												intervalToDuration({
													start: new Date(deployment.createdAt),
													end: new Date(deployment.completedAt),
												}),
											)
										: "N/A"}
								</span>
							</div>
						</div>
					</div>

					{/* Preview URLs */}
					{deployment.previewUrls &&
						!isInProgress &&
						deployment.status === "success" && (
							<div className="border-t pt-4">
								<h2 className="text-lg font-semibold mb-3">Preview Links</h2>
								<div className="space-y-3">
									{deployment.previewUrls.production && (
										<div className="bg-muted rounded-lg p-3">
											<div className="flex items-center justify-between">
												<div>
													<p className="text-sm font-medium mb-1">
														Production (Latest on {deployment.branch})
													</p>
													<a
														href={`https://${deployment.previewUrls.production}.${config.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-all"
													>
														{deployment.previewUrls.production}.
														{config.customDomain}
													</a>
												</div>
												<ExternalLink className="h-4 w-4 text-muted-foreground" />
											</div>
										</div>
									)}
									<div className="bg-muted rounded-lg p-3">
										<div className="flex items-center justify-between">
											<div>
												<p className="text-sm font-medium mb-1">
													SHA Preview (This Commit)
												</p>
												<a
													href={`https://${deployment.previewUrls.sha}.${config.customDomain}`}
													target="_blank"
													rel="noopener noreferrer"
													className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-all"
												>
													{deployment.previewUrls.sha}.{config.customDomain}
												</a>
											</div>
											<ExternalLink className="h-4 w-4 text-muted-foreground" />
										</div>
									</div>
									{deployment.previewUrls.branch && (
										<div className="bg-muted rounded-lg p-3">
											<div className="flex items-center justify-between">
												<div>
													<p className="text-sm font-medium mb-1">
														Branch Preview (Latest on {deployment.branch})
													</p>
													<a
														href={`https://${deployment.previewUrls.branch}.${config.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-all"
													>
														{deployment.previewUrls.branch}.
														{config.customDomain}
													</a>
												</div>
												<ExternalLink className="h-4 w-4 text-muted-foreground" />
											</div>
										</div>
									)}
								</div>
							</div>
						)}

					{/* Error Message */}
					{deployment.errorMessage && (
						<div className="border-t pt-4">
							<h2 className="text-lg font-semibold text-red-900 dark:text-red-100 mb-3">
								Error Details
							</h2>
							<div className="bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-lg p-4 min-w-0">
								<pre className="text-sm text-red-900 dark:text-red-100 font-mono whitespace-pre overflow-auto max-h-96 max-w-lg">
									{deployment.errorMessage}
								</pre>
							</div>
						</div>
					)}

					{/* Logs Section with Tabs */}
					<div className="border-t pt-4">
						<div className="flex items-center justify-between mb-3">
							<h2 className="text-lg font-semibold">Logs</h2>
							<div className="flex gap-2">
								<button
									onClick={() => setActiveTab("build")}
									className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${
										activeTab === "build"
											? "bg-primary text-primary-foreground"
											: "bg-muted text-muted-foreground hover:bg-muted/80"
									}`}
								>
									Build Logs {logsData?.total ? `(${logsData.total})` : ""}
								</button>
								<button
									onClick={() => setActiveTab("live")}
									className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${
										activeTab === "live"
											? "bg-primary text-primary-foreground"
											: "bg-muted text-muted-foreground hover:bg-muted/80"
									}`}
								>
									Live Logs{" "}
									{liveLogsData?.total ? `(${liveLogsData.total})` : ""}
								</button>
							</div>
						</div>

						{activeTab === "build" ? (
							isInProgress && (!logsData || logsData.logs.length === 0) ? (
								<div className="bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto max-h-[250px] overflow-y-auto">
									<div className="text-sm text-gray-400">
										Waiting for build runner...
									</div>
								</div>
							) : logsData && logsData.logs.length > 0 ? (
								<div
									ref={logsContainerRef}
									className="bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto max-h-[250px] overflow-y-auto"
								>
									{logsLoading ? (
										<div className="text-sm text-gray-400">Loading logs...</div>
									) : (
										<div className="space-y-1">
											{logsData.logs.map((log) => (
												<div
													key={log.id}
													className="text-xs font-mono flex gap-3"
												>
													<span className="text-gray-500 shrink-0 w-32">
														{new Date(log.createdAt).toLocaleTimeString()}
													</span>
													{log.command && (
														<span className="text-blue-400 shrink-0 w-40 truncate">
															[{log.command}]
														</span>
													)}
													<span
														className={`break-all ${
															log.level === "error"
																? "text-red-400"
																: log.level === "warning"
																	? "text-yellow-400"
																	: "text-gray-300"
														}`}
													>
														<AnsiText>{log.message}</AnsiText>
													</span>
												</div>
											))}
										</div>
									)}
								</div>
							) : (
								<div className="bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto max-h-[250px] overflow-y-auto">
									<div className="text-sm text-gray-400">
										No build logs available
									</div>
								</div>
							)
						) : (
							<div className="space-y-3">
								{/* Log Mode and Time Range Controls */}
								<div className="flex items-center gap-3 flex-wrap">
									<div className="flex gap-2">
										<button
											onClick={() => setLogMode("live")}
											className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
												logMode === "live"
													? "bg-green-600 text-white"
													: "bg-muted text-muted-foreground hover:bg-muted/80"
											}`}
										>
											● Live
										</button>
										<button
											onClick={() => setLogMode("historical")}
											className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
												logMode === "historical"
													? "bg-blue-600 text-white"
													: "bg-muted text-muted-foreground hover:bg-muted/80"
											}`}
										>
											Historical
										</button>
									</div>

									{logMode === "historical" && (
										<select
											value={timeRange}
											onChange={(e) => setTimeRange(e.target.value)}
											className="px-3 py-1.5 text-xs font-medium rounded bg-muted text-foreground border border-border"
										>
											{timeRanges.map((range) => (
												<option key={range.value} value={range.value}>
													Last {range.label}
												</option>
											))}
										</select>
									)}

									{logMode === "live" && (
										<span className="text-xs text-muted-foreground">
											Auto-refreshing every 2 seconds
										</span>
									)}
								</div>

								{/* Logs Display */}
								<div
									ref={logsContainerRef}
									className="bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto max-h-[250px] overflow-y-auto"
								>
									{liveLogsLoading ? (
										<div className="text-sm text-gray-400">Loading logs...</div>
									) : liveLogsData && liveLogsData.logs.length > 0 ? (
										<div className="space-y-1">
											{liveLogsData.logs.map((log) => (
												<div
													key={log.id}
													className="text-xs font-mono flex gap-3"
												>
													<span className="text-gray-500 shrink-0 w-32">
														{new Date(log.createdAt).toLocaleTimeString()}
													</span>
													<span
														className={`shrink-0 w-16 ${getLogLevelColor(log.level)}`}
													>
														[{getLogLevelName(log.level)}]
													</span>
													<span
														className={`break-all ${getLogLevelColor(log.level)}`}
													>
														{log.message}
													</span>
												</div>
											))}
										</div>
									) : (
										<div className="text-sm text-gray-400">
											No live logs available
											{logMode === "historical" && " in selected time range"}
										</div>
									)}
								</div>
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
