"use client";

import { formatDuration, intervalToDuration } from "date-fns";
import {
	ArrowLeft,
	Ban,
	ExternalLink,
	RotateCw,
	Undo2,
	GitBranch,
	GitCommit,
	GitMerge,
	Calendar,
	CheckCircle,
	Clock,
	Activity,
	Loader2,
	Lock,
	Server,
	Wrench,
	ChevronRight,
	ChevronDown,
	Globe,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import {
	LogsViewer,
	httpStatusField,
	httpMethodField,
	buildCommandField,
	requestUrlField,
	type LogEntry,
} from "@/components/logs-viewer";
import { RequestLogsOffNotice } from "@/components/settings/request-logs-off-notice";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { getStatusDisplay } from "@/lib/status-utils";

import {
	getPullRequestUrl,
	isGitHubAuthError,
	isPloyRepository,
	PLOY_GIT_LABEL,
} from "@meetploy/shared";
import { Button, Card, GlassContainer, Tag, Time } from "@meetploy/storybook";

type TimeRange = "1m" | "30m" | "1h" | "4h" | "12h" | "24h" | "7d" | "30d";

interface LinkCardProps {
	icon: React.ElementType;
	label: string;
	subLabel: string;
	url: string;
}

function LinkCard({ icon: Icon, label, subLabel, url }: LinkCardProps) {
	return (
		<GlassContainer rounded="xl" shadow="md" className="group">
			<div className="flex items-center p-3 gap-3">
				<GlassContainer
					rounded="lg"
					shadow="sm"
					className="w-9 h-9 flex items-center justify-center flex-shrink-0"
				>
					<Icon className="w-4 h-4 text-muted-foreground" />
				</GlassContainer>

				<div className="flex-1 min-w-0">
					<div className="flex items-baseline gap-2 mb-1">
						<span className="font-semibold text-sm dark:text-white text-gray-900">
							{label}
						</span>
						<span className="text-xs text-muted-foreground truncate">
							{subLabel}
						</span>
					</div>
					<a
						href={`https://${url}`}
						target="_blank"
						rel="noopener noreferrer"
						className="text-sm font-mono text-blue-500 hover:underline truncate block"
					>
						{url}
					</a>
				</div>

				<a
					href={`https://${url}`}
					target="_blank"
					rel="noopener noreferrer"
					className="p-2 rounded-lg hover:bg-accent transition-colors"
				>
					<ExternalLink className="w-4 h-4 text-muted-foreground" />
				</a>
			</div>
		</GlassContainer>
	);
}

interface LogSectionProps {
	icon: React.ElementType;
	label: string;
	count: number;
	defaultExpanded?: boolean;
	timeRange?: TimeRange;
	onTimeRangeChange?: (range: TimeRange | undefined) => void;
	children?: React.ReactNode;
}

function LogSection({
	icon: Icon,
	label,
	count,
	defaultExpanded = false,
	timeRange,
	onTimeRangeChange,
	children,
}: LogSectionProps) {
	const [isExpanded, setIsExpanded] = useState(defaultExpanded);

	return (
		<div className="border-b border-border last:border-0">
			<button
				onClick={() => {
					setIsExpanded(!isExpanded);
				}}
				className="w-full flex items-center justify-between px-4 py-3 hover:bg-accent/50 transition-colors"
			>
				<div className="flex items-center gap-3">
					{isExpanded ? (
						<ChevronDown className="w-4 h-4 text-muted-foreground" />
					) : (
						<ChevronRight className="w-4 h-4 text-muted-foreground" />
					)}
					<Icon className="w-4 h-4 text-muted-foreground" />
					<span className="text-sm font-medium dark:text-white text-gray-900">
						{label}
					</span>
					<span className="px-2 py-0.5 rounded-full text-xs font-medium bg-accent text-muted-foreground">
						{count}
					</span>
				</div>
				{onTimeRangeChange ? (
					<select
						value={timeRange ?? ""}
						onChange={(e) => {
							e.stopPropagation();
							onTimeRangeChange((e.target.value as TimeRange) || undefined);
						}}
						onClick={(e) => {
							e.stopPropagation();
						}}
						className="text-xs border rounded px-2 py-1 bg-background text-muted-foreground"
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
				) : (
					<span className="text-xs text-muted-foreground">Last 20 logs</span>
				)}
			</button>

			{isExpanded && children && <div className="px-4 pb-3">{children}</div>}
		</div>
	);
}

function CommitMessage({ message }: { message: string }) {
	const [isExpanded, setIsExpanded] = useState(false);

	const [title, ...rest] = message.split("\n");
	const body = rest.join("\n").trim();

	return (
		<div>
			<div className="flex items-start gap-2">
				<div className="text-sm dark:text-white text-gray-900 font-medium">
					{title}
				</div>
				{body && (
					<button
						type="button"
						onClick={() => {
							setIsExpanded(!isExpanded);
						}}
						aria-expanded={isExpanded}
						className="shrink-0 text-muted-foreground hover:text-foreground transition-colors"
						title={isExpanded ? "Hide details" : "Show details"}
					>
						{isExpanded ? (
							<ChevronDown className="w-4 h-4" />
						) : (
							<ChevronRight className="w-4 h-4" />
						)}
					</button>
				)}
			</div>
			{body && isExpanded && (
				<div className="mt-2 text-sm text-muted-foreground whitespace-pre-wrap break-words">
					{body}
				</div>
			)}
		</div>
	);
}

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
	const [isCancelling, setIsCancelling] = useState(false);
	const [showCancelConfirm, setShowCancelConfirm] = useState(false);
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

	const cancelMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/cancel",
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
					requestId: log.requestId,
					attribution: log.attribution,
					diagnosticTimeline: log.diagnosticTimeline,
					method: log.method,
					path: log.path,
					statusCode: log.statusCode,
					wallTime: log.wallTime,
					cpuTime: log.cpuTime,
					requestSize: log.requestSize,
					responseSize: log.responseSize,
					caller: log.caller,
					trigger: log.trigger,
				},
			},
		}));
	}, [requestLogsData?.logs]);

	const buildWarnings = useMemo(
		() => (logsData?.logs ?? []).filter((log) => log.level === "warning"),
		[logsData?.logs],
	);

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

	const handleCancel = async () => {
		setIsCancelling(true);
		setShowCancelConfirm(false);

		try {
			await cancelMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
			});
		} catch (error) {
			console.error("Failed to cancel deployment:", error);
		} finally {
			setIsCancelling(false);
		}
	};

	if (isLoading) {
		return (
			<div className="space-y-8 py-8">
				<Button
					variant="ghost"
					size="sm"
					render={
						<Link
							prefetch={true}
							href={`/dashboard/${orgId}/${projectId}/deployments`}
						/>
					}
				>
					<ArrowLeft className="mr-2 h-4 w-4" />
					Back to Deployments
				</Button>
				<div className="text-sm text-muted-foreground">Loading...</div>
			</div>
		);
	}

	if (!data) {
		return (
			<div className="space-y-8 py-8">
				<Button
					variant="ghost"
					size="sm"
					render={
						<Link
							prefetch={true}
							href={`/dashboard/${orgId}/${projectId}/deployments`}
						/>
					}
				>
					<ArrowLeft className="mr-2 h-4 w-4" />
					Back to Deployments
				</Button>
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

	const duration =
		deployment.completedAt && deployment.createdAt
			? formatDuration(
					intervalToDuration({
						start: new Date(deployment.createdAt),
						end: new Date(deployment.completedAt),
					}),
				)
			: null;

	return (
		<div className="space-y-8 py-8">
			{/* Cancel Confirmation Modal */}
			{showCancelConfirm && (
				<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
					<Card className="max-w-md mx-4">
						<div className="p-6">
							<h2 className="text-lg font-bold mb-2">Cancel Deployment</h2>
							<p className="text-sm text-muted-foreground mb-4">
								Are you sure you want to cancel this deployment? The build will
								be stopped and the deployment marked as canceled.
							</p>
							<div className="flex gap-3 justify-end">
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										setShowCancelConfirm(false);
									}}
									disabled={isCancelling}
								>
									Keep building
								</Button>
								<Button
									variant="destructive"
									size="sm"
									onClick={() => void handleCancel()}
									disabled={isCancelling}
								>
									<Ban
										className={`mr-2 h-4 w-4 ${isCancelling ? "animate-spin" : ""}`}
									/>
									{isCancelling ? "Canceling..." : "Cancel deployment"}
								</Button>
							</div>
						</div>
					</Card>
				</div>
			)}

			{/* Rollback Confirmation Modal */}
			{showRollbackConfirm && (
				<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
					<Card className="max-w-md mx-4">
						<div className="p-6">
							<h2 className="text-lg font-bold mb-2">Confirm Rollback</h2>
							<p className="text-sm text-muted-foreground mb-4">
								Are you sure you want to rollback production to this deployment?
								This will make this deployment the active production deployment.
							</p>
							<div className="flex gap-3 justify-end">
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										setShowRollbackConfirm(false);
									}}
									disabled={isRollingBack}
								>
									Cancel
								</Button>
								<Button
									variant="destructive"
									size="sm"
									onClick={() => void handleRollback()}
									disabled={isRollingBack}
								>
									<Undo2
										className={`mr-2 h-4 w-4 ${isRollingBack ? "animate-spin" : ""}`}
									/>
									{isRollingBack ? "Rolling back..." : "Rollback"}
								</Button>
							</div>
						</div>
					</Card>
				</div>
			)}

			{/* Header */}
			<header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
				<div className="space-y-2">
					<Button
						variant="ghost"
						size="sm"
						className="mb-2"
						render={
							<Link
								prefetch={true}
								href={`/dashboard/${orgId}/${projectId}/deployments`}
							/>
						}
					>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back to Deployments
					</Button>
					{deployment.repository && (
						<div className="flex items-center gap-2 text-sm text-muted-foreground">
							<GitBranch className="w-4 h-4" />
							<span>
								{isPloyRepository(deployment.repository)
									? PLOY_GIT_LABEL
									: deployment.repository.fullName.split("/")[0]}
							</span>
							<span className="text-muted-foreground/50">/</span>
							<span>{deployment.repository.name}</span>
						</div>
					)}
					<h1 className="text-3xl font-bold tracking-tight dark:text-white text-gray-900">
						{deployment.project.name}
					</h1>
				</div>

				<div className="flex items-center gap-3 flex-wrap">
					{deployment.status === "success" ? (
						<Tag
							variant="success"
							icon={<CheckCircle className="w-3.5 h-3.5" />}
						>
							Success
						</Tag>
					) : deployment.status === "failure" ? (
						<Tag variant="error" icon={<XCircle className="w-3.5 h-3.5" />}>
							Failed
						</Tag>
					) : (
						<Tag>{statusDisplay.label}</Tag>
					)}
					{isCurrent && <Tag>Production</Tag>}

					{isInProgress && (
						<Button
							variant="outline"
							size="sm"
							disabled={isCancelling}
							onClick={() => {
								setShowCancelConfirm(true);
							}}
						>
							{isCancelling ? (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							) : (
								<Ban className="mr-2 h-4 w-4" />
							)}
							Cancel
						</Button>
					)}
					{canRollback && (
						<Button
							variant="outline"
							size="sm"
							disabled={isRollingBack}
							onClick={() => {
								setShowRollbackConfirm(true);
							}}
						>
							<Undo2 className="mr-2 h-4 w-4" />
							Rollback
						</Button>
					)}
					{canRetry && (
						<Button
							size="sm"
							disabled={isRetrying}
							onClick={() => void handleRetry()}
						>
							<RotateCw
								className={`mr-2 h-4 w-4 ${isRetrying ? "animate-spin" : ""}`}
							/>
							Retry
						</Button>
					)}
				</div>
			</header>

			{/* Main Content */}
			<main className="space-y-8">
				{/* Commit Information */}
				<div className="space-y-4">
					<h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
						Commit Information
					</h3>

					<Card className="p-0">
						<div className="p-4">
							<div className="grid grid-cols-1 md:grid-cols-2 gap-6">
								{/* Left Column */}
								<div className="space-y-4">
									<div>
										<div className="text-xs text-muted-foreground mb-2">
											Commit SHA
										</div>
										<div className="flex items-center gap-2">
											<GitCommit className="w-4 h-4 text-muted-foreground" />
											<span className="font-mono text-sm dark:text-white text-gray-900 bg-accent px-2 py-0.5 rounded">
												{deployment.commitSha.substring(0, 7)}
											</span>
										</div>
									</div>

									{deployment.commitMessage && (
										<div>
											<div className="text-xs text-muted-foreground mb-2">
												Message
											</div>
											<CommitMessage message={deployment.commitMessage} />
										</div>
									)}

									{deployment.prNumber &&
										getPullRequestUrl(
											deployment.repository,
											deployment.prNumber,
										) && (
											<div>
												<div className="text-xs text-muted-foreground mb-2">
													Pull Request
												</div>
												<a
													href={
														getPullRequestUrl(
															deployment.repository,
															deployment.prNumber,
														) ?? undefined
													}
													target="_blank"
													rel="noopener noreferrer"
													className="text-sm text-purple-500 hover:underline"
												>
													#{deployment.prNumber}
												</a>
											</div>
										)}
								</div>

								{/* Right Column */}
								<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
									<div>
										<div className="text-xs text-muted-foreground mb-2">
											Created
										</div>
										<div className="flex items-center gap-2 text-sm dark:text-white text-gray-900">
											<Calendar className="w-4 h-4 text-muted-foreground" />
											<Time timestamp={deployment.createdAt} />
										</div>
									</div>

									{deployment.completedAt && (
										<div>
											<div className="text-xs text-muted-foreground mb-2">
												Completed
											</div>
											<div className="flex items-center gap-2 text-sm dark:text-white text-gray-900">
												<CheckCircle className="w-4 h-4 text-muted-foreground" />
												<Time timestamp={deployment.completedAt} />
											</div>
										</div>
									)}

									{duration && (
										<div>
											<div className="text-xs text-muted-foreground mb-2">
												Duration
											</div>
											<div className="flex items-center gap-2 text-sm dark:text-white text-gray-900">
												<Clock className="w-4 h-4 text-muted-foreground" />
												<span>{duration}</span>
											</div>
										</div>
									)}
								</div>
							</div>
						</div>
					</Card>
				</div>

				{/* Preview Links */}
				{deployment.previewUrls &&
					!isInProgress &&
					deployment.status === "success" && (
						<div className="space-y-4">
							<h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
								Preview Links
							</h3>

							<div className="space-y-3">
								{deployment.previewUrls.production && (
									<LinkCard
										icon={Globe}
										label="Production"
										subLabel={`(Latest on ${deployment.branch})`}
										url={`${deployment.previewUrls.production}.${config.customDomain}`}
									/>
								)}
								{deployment.previewUrls.customDomain && (
									<LinkCard
										icon={Globe}
										label="Custom Domain"
										subLabel={`(Latest on ${deployment.branch})`}
										url={deployment.previewUrls.customDomain}
									/>
								)}
								<LinkCard
									icon={GitMerge}
									label="SHA Preview"
									subLabel="(This Commit)"
									url={`${deployment.previewUrls.sha}.${config.customDomain}`}
								/>
								{deployment.previewUrls.branch && (
									<LinkCard
										icon={GitBranch}
										label="Branch Preview"
										subLabel={`(Latest on ${deployment.branch})`}
										url={`${deployment.previewUrls.branch}.${config.customDomain}`}
									/>
								)}
							</div>
							{deployment.urls && deployment.urls.protection !== "none" && (
								<p className="text-muted-foreground flex items-start gap-2 text-sm">
									<Lock className="mt-0.5 size-4 shrink-0" />
									{deployment.urls.protection === "all"
										? "This project is private. Its links open only for members of this organization who are signed in to Ploy."
										: "Previews are private. The SHA and branch links open only for members of this organization who are signed in to Ploy."}
								</p>
							)}
						</div>
					)}

				{/* Error Message */}
				{deployment.errorMessage && (
					<div className="space-y-4">
						<h3 className="text-xs font-semibold tracking-wider text-red-500 uppercase">
							Error Details
						</h3>
						<Card className="border-red-500/50 dark:bg-red-950/20 bg-red-50/50">
							<div className="p-4 space-y-3">
								<pre className="text-sm text-red-900 dark:text-red-100 font-mono whitespace-pre-wrap overflow-auto max-h-96">
									{deployment.errorMessage}
								</pre>
								{isGitHubAuthError(deployment.errorMessage) &&
									!isPloyRepository(deployment.repository) && (
										<GitHubReconnectActions />
									)}
							</div>
						</Card>
					</div>
				)}

				{deployment.status === "success" && buildWarnings.length > 0 && (
					<div className="space-y-4">
						<h3 className="text-xs font-semibold tracking-wider text-amber-600 dark:text-amber-400 uppercase">
							Build Warnings ({buildWarnings.length})
						</h3>
						<Card className="border-amber-500/50 bg-amber-50/50 dark:bg-amber-950/20">
							<ul className="p-4 space-y-3">
								{buildWarnings.map((log) => (
									<li key={log.id}>
										<pre className="text-sm text-amber-900 dark:text-amber-100 font-mono whitespace-pre-wrap overflow-auto max-h-48">
											{log.message}
										</pre>
									</li>
								))}
							</ul>
						</Card>
					</div>
				)}

				{/* System Logs */}
				<div className="space-y-3">
					<h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
						System Logs
					</h3>
					<RequestLogsOffNotice>
						Newer requests are not recorded.
					</RequestLogsOffNotice>

					<Card className="overflow-hidden p-0">
						{/* Live Logs */}
						{deployment.status === "success" && (
							<LogSection
								icon={Activity}
								label="Live Logs"
								count={liveLogsData?.total ?? 0}
								timeRange={liveLogsTimeRange}
								onTimeRangeChange={setLiveLogsTimeRange}
							>
								<LogsViewer
									logs={(liveLogsData?.logs ?? []) as LogEntry[]}
									isLoading={liveLogsLoading && !liveLogsData}
									emptyMessage="No runtime logs yet. Logs will appear here when the deployment is accessed."
									summaryFields={[requestUrlField]}
								/>
							</LogSection>
						)}

						{/* Request Logs */}
						{deployment.status === "success" && (
							<LogSection
								icon={Server}
								label="Request Logs"
								count={requestLogsData?.total ?? 0}
								timeRange={requestLogsTimeRange}
								onTimeRangeChange={setRequestLogsTimeRange}
							>
								<LogsViewer
									logs={requestLogs}
									isLoading={requestLogsLoading && !requestLogsData}
									emptyMessage="No requests yet. Requests will appear here when the deployment is accessed."
									summaryFields={[httpStatusField, httpMethodField]}
									showTimings
								/>
							</LogSection>
						)}

						{/* Build Logs */}
						<LogSection
							icon={Wrench}
							label="Build Logs"
							count={logsData?.total ?? 0}
							defaultExpanded
						>
							{isInProgress && (!logsData || logsData.logs.length === 0) ? (
								<LogsViewer
									logs={[]}
									emptyMessage="Waiting for build runner..."
								/>
							) : (
								<LogsViewer
									logs={(logsData?.logs ?? []) as LogEntry[]}
									isLoading={logsLoading}
									parseAnsi
									summaryFields={[buildCommandField]}
								/>
							)}
						</LogSection>
					</Card>
				</div>
			</main>

			{/* Footer */}
			<footer className="pt-8 pb-4 text-center text-xs text-muted-foreground">
				<p>Deployment ID: {deploymentId}</p>
			</footer>
		</div>
	);
}
