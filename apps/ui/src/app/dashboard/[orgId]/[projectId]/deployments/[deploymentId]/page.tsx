"use client";

import { formatDuration, intervalToDuration } from "date-fns";
import { ArrowLeft, ExternalLink, RotateCw, Undo2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import {
	LogsViewer,
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
	type LogEntry,
} from "@/components/logs-viewer";
import { Button } from "@/lib/components/button";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { getStatusDisplay } from "@/lib/status-utils";
import { formatLogDateTime } from "@/lib/utils";

type TimeRange = "1m" | "30m" | "1h" | "4h" | "12h" | "24h" | "7d" | "30d";

export default function DeploymentDetailPage() {
	const params = useParams();
	const api = useApi();
	const router = useRouter();
	const config = useAppConfig();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const deploymentId = params.deploymentId as string;
	const [isRetrying, setIsRetrying] = useState(false);
	const [isRollingBack, setIsRollingBack] = useState(false);
	const [showRollbackConfirm, setShowRollbackConfirm] = useState(false);
	const [liveLogsTimeRange, setLiveLogsTimeRange] = useState<
		TimeRange | undefined
	>(undefined);
	const [requestLogsTimeRange, setRequestLogsTimeRange] = useState<
		TimeRange | undefined
	>(undefined);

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
			refetchOnMount: true,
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

	// Fetch project to get latestDeploymentId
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
			refetchOnMount: true,
			refetchInterval: 5000,
		},
	);

	const isInProgress =
		data?.deployment.status === "pending" ||
		data?.deployment.status === "syncing" ||
		data?.deployment.status === "building" ||
		data?.deployment.status === "uploading";

	// Fetch live runtime logs
	const { data: liveLogsData, isLoading: liveLogsLoading } = api.useQuery(
		"get",
		"/deployments/{deploymentId}/live-logs",
		{
			params: {
				path: {
					deploymentId,
				},
				query: {
					timeRange: liveLogsTimeRange,
					limit: "20",
				},
			},
		},
		{
			refetchOnMount: true,
			refetchInterval: 5000,
		},
	);

	// Fetch request logs
	const { data: requestLogsData, isLoading: requestLogsLoading } = api.useQuery(
		"get",
		"/deployments/{deploymentId}/request-logs",
		{
			params: {
				path: {
					deploymentId,
				},
				query: {
					timeRange: requestLogsTimeRange,
					limit: "20",
				},
			},
		},
		{
			refetchOnMount: true,
			refetchInterval: 5000,
		},
	);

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
			refetchOnMount: true,
			refetchInterval: isInProgress ? 1000 : false,
		},
	);

	const retryMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/retry",
	);

	const rollbackMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/rollback",
	);

	// Transform request logs to unified format with http field
	const requestLogs = useMemo((): LogEntry[] => {
		if (!requestLogsData?.logs) {
			return [];
		}
		return requestLogsData.logs.map((log) => ({
			id: log.id,
			timestamp: log.timestamp,
			level: "info" as const,
			message: {
				http: {
					method: log.method,
					path: log.path,
					statusCode: log.statusCode,
					wallTime: log.wallTime,
				},
			},
		}));
	}, [requestLogsData?.logs]);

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

	const handleRollback = async () => {
		setIsRollingBack(true);
		setShowRollbackConfirm(false);

		try {
			await rollbackMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
			});

			router.push(`/dashboard/${orgId}/${projectId}`);
		} catch (error) {
			console.error("Failed to rollback deployment:", error);
			setIsRollingBack(false);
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
	const statusDisplay = getStatusDisplay(deployment.status, {
		separateColors: true,
	});
	const canRetry =
		deployment.status === "failure" ||
		deployment.status === "success" ||
		deployment.status === "timeout";
	const canRollback = deployment.status === "success";
	const isCurrent = projectData?.project.latestDeploymentId === deploymentId;

	return (
		<div className="space-y-6">
			{showRollbackConfirm && (
				<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
					<div className="bg-card border rounded-lg p-6 max-w-md mx-4">
						<h2 className="text-lg font-bold mb-2">Confirm Rollback</h2>
						<p className="text-sm text-muted-foreground mb-4">
							Are you sure you want to rollback production to this deployment?
							This will make this deployment the active production deployment.
						</p>
						<div className="flex gap-3 justify-end">
							<Button
								variant="outline"
								size="sm"
								onClick={() => setShowRollbackConfirm(false)}
								disabled={isRollingBack}
							>
								Cancel
							</Button>
							<Button
								variant="destructive"
								size="sm"
								onClick={handleRollback}
								disabled={isRollingBack}
							>
								<Undo2
									className={`mr-2 h-4 w-4 ${isRollingBack ? "animate-spin" : ""}`}
								/>
								{isRollingBack ? "Rolling back..." : "Rollback"}
							</Button>
						</div>
					</div>
				</div>
			)}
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
				<div className="flex gap-2">
					{canRollback && (
						<Button
							variant="outline"
							size="sm"
							disabled={isRollingBack}
							onClick={() => setShowRollbackConfirm(true)}
						>
							<Undo2 className="mr-2 h-4 w-4" />
							Rollback to This
						</Button>
					)}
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
			</div>

			<div
				className={`rounded-lg border p-8 min-w-0 overflow-hidden ${isCurrent ? "bg-green-50/50 dark:bg-green-950/20 border-green-500/30" : "bg-card"}`}
			>
				<div className="flex items-start justify-between mb-6 gap-4 min-w-0">
					<div className="min-w-0 flex-1">
						<p className="text-sm text-muted-foreground truncate">
							Project:{" "}
							<span className="font-medium">{deployment.project.name}</span>
						</p>
						{deployment.repository && (
							<p className="text-sm text-muted-foreground mt-1 truncate">
								Repository:{" "}
								<span className="font-medium">
									{deployment.repository.fullName}
								</span>
							</p>
						)}
					</div>
					<div className="flex items-center gap-2 flex-shrink-0">
						<div
							className={`flex items-center gap-2 px-4 py-2 rounded-full ${statusDisplay.color} ${statusDisplay.bgColor}`}
						>
							<span className="text-lg">{statusDisplay.icon}</span>
							<span className="font-semibold">{statusDisplay.label}</span>
						</div>
						{isCurrent && (
							<span className="inline-flex items-center gap-1 rounded-full px-4 py-2 text-sm font-semibold bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
								Production
							</span>
						)}
					</div>
				</div>

				<div className="space-y-6 min-w-0">
					{/* Commit Information */}
					<div className="border-t pt-4 min-w-0">
						<h2 className="text-lg font-semibold mb-3">Commit Information</h2>
						<div className="bg-muted rounded-lg p-4 space-y-2 min-w-0">
							<div className="flex justify-between gap-4">
								<span className="text-sm text-muted-foreground flex-shrink-0">
									Commit SHA:
								</span>
								<span className="text-sm font-mono flex-shrink-0">
									{deployment.commitSha.substring(0, 7)}
								</span>
							</div>
							{deployment.commitMessage && (
								<div className="flex justify-between gap-4 min-w-0">
									<span className="text-sm text-muted-foreground flex-shrink-0">
										Message:
									</span>
									<span
										className="text-sm truncate"
										title={deployment.commitMessage}
									>
										{deployment.commitMessage}
									</span>
								</div>
							)}
							{deployment.prNumber && deployment.repository && (
								<div className="flex justify-between">
									<span className="text-sm text-muted-foreground">
										Pull Request:
									</span>
									<a
										href={`https://github.com/${deployment.repository.fullName}/pull/${deployment.prNumber}`}
										target="_blank"
										rel="noopener noreferrer"
										className="text-sm text-purple-600 dark:text-purple-400 hover:underline"
									>
										#{deployment.prNumber}
									</a>
								</div>
							)}
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">Started:</span>
								<span className="text-sm">
									{deployment.startedAt
										? formatLogDateTime(deployment.startedAt)
										: "N/A"}
								</span>
							</div>
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">Created:</span>
								<span className="text-sm">
									{formatLogDateTime(deployment.createdAt)}
								</span>
							</div>
							{deployment.completedAt && (
								<div className="flex justify-between">
									<span className="text-sm text-muted-foreground">
										Completed:
									</span>
									<span className="text-sm">
										{formatLogDateTime(deployment.completedAt)}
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
							<div className="border-t pt-4 min-w-0">
								<h2 className="text-lg font-semibold mb-3">Preview Links</h2>
								<div className="space-y-3 min-w-0">
									{deployment.previewUrls.production && (
										<div className="bg-muted rounded-lg p-3 min-w-0 overflow-hidden">
											<div className="flex items-center justify-between gap-2 min-w-0">
												<div className="min-w-0 flex-1">
													<p className="text-sm font-medium mb-1">
														Production (Latest on {deployment.branch})
													</p>
													<a
														href={`https://${deployment.previewUrls.production}.${config.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-words block"
													>
														{deployment.previewUrls.production}.
														{config.customDomain}
													</a>
												</div>
												<ExternalLink className="h-4 w-4 text-muted-foreground flex-shrink-0" />
											</div>
										</div>
									)}
									{deployment.previewUrls.customDomain && (
										<div className="bg-muted rounded-lg p-3 min-w-0 overflow-hidden">
											<div className="flex items-center justify-between gap-2 min-w-0">
												<div className="min-w-0 flex-1">
													<p className="text-sm font-medium mb-1">
														Custom Domain (Latest on {deployment.branch})
													</p>
													<a
														href={`https://${deployment.previewUrls.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-words block"
													>
														{deployment.previewUrls.customDomain}
													</a>
												</div>
												<ExternalLink className="h-4 w-4 text-muted-foreground flex-shrink-0" />
											</div>
										</div>
									)}
									<div className="bg-muted rounded-lg p-3 min-w-0 overflow-hidden">
										<div className="flex items-center justify-between gap-2 min-w-0">
											<div className="min-w-0 flex-1">
												<p className="text-sm font-medium mb-1">
													SHA Preview (This Commit)
												</p>
												<a
													href={`https://${deployment.previewUrls.sha}.${config.customDomain}`}
													target="_blank"
													rel="noopener noreferrer"
													className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-words block"
												>
													{deployment.previewUrls.sha}.{config.customDomain}
												</a>
											</div>
											<ExternalLink className="h-4 w-4 text-muted-foreground flex-shrink-0" />
										</div>
									</div>
									{deployment.previewUrls.branch && (
										<div className="bg-muted rounded-lg p-3 min-w-0 overflow-hidden">
											<div className="flex items-center justify-between gap-2 min-w-0">
												<div className="min-w-0 flex-1">
													<p className="text-sm font-medium mb-1">
														Branch Preview (Latest on {deployment.branch})
													</p>
													<a
														href={`https://${deployment.previewUrls.branch}.${config.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-sm text-blue-600 dark:text-blue-400 hover:underline break-words block"
													>
														{deployment.previewUrls.branch}.
														{config.customDomain}
													</a>
												</div>
												<ExternalLink className="h-4 w-4 text-muted-foreground flex-shrink-0" />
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

					{/* Live Runtime Logs */}
					{deployment.status === "success" && (
						<div className="border-t pt-4">
							<div className="flex items-center justify-between mb-3">
								<h2 className="text-lg font-semibold">
									Live Logs ({liveLogsData?.total || 0})
								</h2>
								<div className="flex gap-2">
									<select
										value={liveLogsTimeRange || ""}
										onChange={(e) =>
											setLiveLogsTimeRange(
												(e.target.value as TimeRange) || undefined,
											)
										}
										className="text-sm border rounded px-2 py-1 bg-background"
									>
										<option value="">Last 20 logs</option>
										<option value="1m">Last 1 minute</option>
										<option value="30m">Last 30 minutes</option>
										<option value="1h">Last 1 hour</option>
										<option value="4h">Last 4 hours</option>
										<option value="12h">Last 12 hours</option>
										<option value="24h">Last 24 hours</option>
										<option value="7d">Last 7 days</option>
										<option value="30d">Last 30 days</option>
									</select>
								</div>
							</div>
							<LogsViewer
								logs={(liveLogsData?.logs || []) as LogEntry[]}
								isLoading={liveLogsLoading && !liveLogsData}
								emptyMessage="No runtime logs yet. Logs will appear here when the deployment is accessed."
								summaryFields={[requestUrlField]}
							/>
						</div>
					)}

					{/* Request Logs */}
					{deployment.status === "success" && (
						<div className="border-t pt-4">
							<div className="flex items-center justify-between mb-3">
								<h2 className="text-lg font-semibold">
									Request Logs ({requestLogsData?.total || 0})
								</h2>
								<div className="flex gap-2">
									<select
										value={requestLogsTimeRange || ""}
										onChange={(e) =>
											setRequestLogsTimeRange(
												(e.target.value as TimeRange) || undefined,
											)
										}
										className="text-sm border rounded px-2 py-1 bg-background"
									>
										<option value="">Last 20 requests</option>
										<option value="1m">Last 1 minute</option>
										<option value="30m">Last 30 minutes</option>
										<option value="1h">Last 1 hour</option>
										<option value="4h">Last 4 hours</option>
										<option value="12h">Last 12 hours</option>
										<option value="24h">Last 24 hours</option>
										<option value="7d">Last 7 days</option>
										<option value="30d">Last 30 days</option>
									</select>
								</div>
							</div>
							<LogsViewer
								logs={requestLogs}
								isLoading={requestLogsLoading && !requestLogsData}
								emptyMessage="No requests yet. Requests will appear here when the deployment is accessed."
								summaryFields={[httpStatusField, httpMethodField]}
								showWallTime
							/>
						</div>
					)}

					{/* Build Logs */}
					{isInProgress && (!logsData || logsData.logs.length === 0) ? (
						<div className="border-t pt-4">
							<h2 className="text-lg font-semibold mb-3">Build Logs</h2>
							<LogsViewer
								logs={[]}
								emptyMessage="Waiting for build runner..."
							/>
						</div>
					) : (
						logsData &&
						logsData.logs.length > 0 && (
							<div className="border-t pt-4">
								<h2 className="text-lg font-semibold mb-3">
									Build Logs ({logsData.total})
								</h2>
								<LogsViewer
									logs={(logsData.logs || []) as LogEntry[]}
									isLoading={logsLoading}
									parseAnsi
									summaryFields={[buildCommandField]}
								/>
							</div>
						)
					)}
				</div>
			</div>
		</div>
	);
}
