"use client";

import { formatDuration, intervalToDuration } from "date-fns";
import { ArrowLeft, ExternalLink, RotateCw } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AnsiText } from "@/components/ansi-text";
import { Button } from "@/lib/components/button";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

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

	// Fetch live logs - refresh every 2s
	const { data: liveLogsData, isLoading: liveLogsLoading } = api.useQuery(
		"get",
		"/deployments/{deploymentId}/live-logs",
		{
			params: {
				path: {
					deploymentId,
				},
			},
		},
		{
			refetchInterval: 2000,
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
							<div
								ref={logsContainerRef}
								className="bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto max-h-[250px] overflow-y-auto"
							>
								{liveLogsLoading ? (
									<div className="text-sm text-gray-400">Loading logs...</div>
								) : liveLogsData && liveLogsData.logs.length > 0 ? (
									<div className="space-y-1">
										{liveLogsData.logs.map((log) => {
											const getLevelColor = (level: number) => {
												if (level >= 30) {
													return "text-red-400";
												}
												if (level >= 20) {
													return "text-yellow-400";
												}
												if (level >= 10) {
													return "text-blue-400";
												}
												return "text-gray-300";
											};

											const getLevelLabel = (level: number) => {
												if (level >= 30) {
													return "ERROR";
												}
												if (level >= 20) {
													return "WARN";
												}
												if (level >= 10) {
													return "INFO";
												}
												return "LOG";
											};

											return (
												<div
													key={log.id}
													className="text-xs font-mono flex gap-3"
												>
													<span className="text-gray-500 shrink-0 w-32">
														{new Date(log.createdAt).toLocaleTimeString()}
													</span>
													<span
														className={`shrink-0 w-16 ${getLevelColor(log.level)}`}
													>
														[{getLevelLabel(log.level)}]
													</span>
													<span
														className={`break-all ${getLevelColor(log.level)}`}
													>
														{log.message}
													</span>
												</div>
											);
										})}
									</div>
								) : (
									<div className="text-sm text-gray-400">
										No live logs available
									</div>
								)}
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
