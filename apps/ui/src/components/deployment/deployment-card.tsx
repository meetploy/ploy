"use client";

import {
	Ban,
	Check,
	Clock,
	Eye,
	ExternalLink,
	FolderGit2,
	GitBranch,
	Globe,
	Loader2,
	RotateCw,
	Undo2,
	X,
} from "lucide-react";
import Link from "next/link";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import { useAppConfig } from "@/lib/config";
import { isDeploymentInProgress } from "@/lib/status-utils";

import {
	getPullRequestUrl,
	isGitHubAuthError,
	isPloyRepository,
} from "@meetploy/shared";
import {
	Button,
	Duration,
	GlassContainer,
	Tag,
	Time,
} from "@meetploy/storybook";

type StatusType =
	| "pending"
	| "syncing"
	| "building"
	| "uploading"
	| "success"
	| "failure"
	| "timeout"
	| "canceled";

const statusConfig: Record<
	StatusType,
	{
		icon: React.ReactNode;
		label: string;
		variant:
			| "default"
			| "success"
			| "error"
			| "warning"
			| "purple"
			| "blue"
			| "orange"
			| "emerald";
	}
> = {
	pending: {
		icon: <Loader2 className="animate-spin" />,
		label: "Pending",
		variant: "default",
	},
	syncing: {
		icon: <Loader2 className="animate-spin" />,
		label: "Syncing",
		variant: "blue",
	},
	building: {
		icon: <Loader2 className="animate-spin" />,
		label: "Building",
		variant: "blue",
	},
	uploading: {
		icon: <Loader2 className="animate-spin" />,
		label: "Uploading",
		variant: "blue",
	},
	success: {
		icon: <Check />,
		label: "Success",
		variant: "success",
	},
	failure: {
		icon: <X />,
		label: "Failed",
		variant: "error",
	},
	timeout: {
		icon: <Clock />,
		label: "Timeout",
		variant: "orange",
	},
	canceled: {
		icon: <Ban />,
		label: "Canceled",
		variant: "default",
	},
};

interface Deployment {
	id: string;
	projectId: string;
	status: string;
	commitSha: string;
	branch: string;
	sanitizedBranch?: string;
	commitMessage?: string | null;
	errorMessage?: string | null;
	prNumber?: number | null;
	createdAt: string;
	completedAt?: string | null;
	project?: {
		name?: string;
		deploymentUrl?: string | null;
	} | null;
	repository?: {
		fullName?: string;
	} | null;
}

interface DeploymentCardProps {
	deployment: Deployment;
	orgId: string;
	deploymentUrl?: string | null;
	isRetrying?: boolean;
	isRollingBack?: boolean;
	isCancelling?: boolean;
	isCurrent?: boolean;
	canRetry?: boolean;
	canRollback?: boolean;
	canCancel?: boolean;
	showProjectName?: boolean;
	onRetry?: (deploymentId: string, e: React.MouseEvent) => void;
	onRollback?: (deploymentId: string) => void;
	onCancel?: (deploymentId: string) => void;
}

export function DeploymentCard({
	deployment,
	orgId,
	deploymentUrl,
	isRetrying = false,
	isRollingBack = false,
	isCancelling = false,
	isCurrent = false,
	canRetry = false,
	canRollback = false,
	canCancel = false,
	showProjectName = false,
	onRetry,
	onRollback,
	onCancel,
}: DeploymentCardProps) {
	const config = useAppConfig();
	const pullRequestUrl = deployment.prNumber
		? getPullRequestUrl(deployment.repository, deployment.prNumber)
		: null;
	const protocol =
		process.env.NEXT_PUBLIC_USE_LOCAL === "true" ? "http" : "https";

	const effectiveDeploymentUrl =
		deploymentUrl ?? deployment.project?.deploymentUrl;

	const isInProgress = isDeploymentInProgress(deployment.status);

	return (
		<GlassContainer
			rounded="2xl"
			shadow="lg"
			className={`p-5 hover:border-gray-300 dark:hover:border-white/[0.15] transition-colors ${isCurrent ? "!border-emerald-500/30 dark:!border-emerald-500/30" : ""}`}
		>
			<div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
				{/* Left Content */}
				<div className="flex-1 min-w-0 space-y-3">
					{/* Header Row: Badges & Metadata */}
					<div className="flex flex-wrap items-center gap-3">
						{showProjectName && (
							<div className="flex items-center gap-2 flex-shrink-0">
								<FolderGit2 className="h-4 w-4 text-muted-foreground" />
								<Link
									prefetch={true}
									href={`/dashboard/${orgId}/${deployment.projectId}`}
									className="font-medium hover:underline"
								>
									{deployment.project?.name ?? "Unknown Project"}
								</Link>
							</div>
						)}
						<Tag
							icon={statusConfig[deployment.status as StatusType]?.icon}
							variant={
								statusConfig[deployment.status as StatusType]?.variant ??
								"default"
							}
						>
							{statusConfig[deployment.status as StatusType]?.label ??
								deployment.status}
						</Tag>
						{isCurrent && (
							<Tag icon={<Globe />} variant="emerald">
								Production
							</Tag>
						)}

						<div className="flex items-center gap-3 text-sm text-muted-foreground ml-1">
							<span className="flex items-center gap-1">
								<span className="font-mono">
									{deployment.commitSha.substring(0, 7)}
								</span>
								{effectiveDeploymentUrl && (
									<a
										href={`${protocol}://${effectiveDeploymentUrl}--${deployment.commitSha.substring(0, 7)}.${config.customDomain}`}
										target="_blank"
										rel="noopener noreferrer"
										className="hover:text-foreground transition-colors"
										title="View SHA preview deployment"
										onClick={(e) => {
											e.stopPropagation();
										}}
									>
										<ExternalLink className="w-3 h-3" />
									</a>
								)}
							</span>

							<span className="flex items-center gap-1">
								<GitBranch className="w-3 h-3" />
								<span className="font-mono truncate max-w-[120px]">
									{deployment.branch}
								</span>
								{effectiveDeploymentUrl && deployment.sanitizedBranch && (
									<a
										href={`${protocol}://${effectiveDeploymentUrl}---${deployment.sanitizedBranch}.${config.customDomain}`}
										target="_blank"
										rel="noopener noreferrer"
										className="hover:text-foreground transition-colors"
										title="View branch deployment"
										onClick={(e) => {
											e.stopPropagation();
										}}
									>
										<ExternalLink className="w-3 h-3" />
									</a>
								)}
							</span>
						</div>

						{deployment.prNumber && pullRequestUrl && (
							<a
								href={pullRequestUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex"
								onClick={(e) => {
									e.stopPropagation();
								}}
							>
								<Tag
									variant="purple"
									className="hover:dark:bg-purple-500/20 hover:bg-purple-100 transition-colors"
								>
									PR #{deployment.prNumber}
								</Tag>
							</a>
						)}
					</div>

					{/* Commit Message */}
					{deployment.commitMessage && (
						<p
							className="text-sm text-foreground/80 leading-relaxed truncate"
							title={deployment.commitMessage}
						>
							{deployment.commitMessage}
						</p>
					)}

					{/* Error Message */}
					{deployment.errorMessage && (
						<div className="text-red-600 dark:text-red-400 text-sm font-mono bg-red-50 dark:bg-red-900/10 px-3 py-2 rounded-lg border border-red-100 dark:border-red-900/20">
							<pre className="whitespace-pre-wrap overflow-auto max-h-32">
								{deployment.errorMessage}
							</pre>
							{isGitHubAuthError(deployment.errorMessage) &&
								!isPloyRepository(deployment.repository) && (
									<GitHubReconnectActions className="mt-3 font-sans" />
								)}
						</div>
					)}
				</div>

				{/* Right Content: Actions & Time */}
				<div className="flex flex-row md:flex-col items-center md:items-end justify-between md:justify-start gap-4 md:gap-2 shrink-0">
					<div className="flex items-center gap-2 text-xs text-muted-foreground whitespace-nowrap order-2 md:order-1">
						<Time timestamp={deployment.createdAt} />
						{(deployment.completedAt || isInProgress) && (
							<span className="flex items-center gap-1">
								<Clock className="h-3 w-3" />
								<Duration
									start={deployment.createdAt}
									end={deployment.completedAt}
									live={isInProgress}
								/>
							</span>
						)}
					</div>

					<div className="flex items-center gap-2 order-1 md:order-2">
						<Button
							variant="outline"
							size="sm"
							className="h-8 text-xs"
							render={
								<Link
									prefetch={true}
									href={`/dashboard/${orgId}/${deployment.projectId}/deployments/${deployment.id}`}
								/>
							}
						>
							<Eye className="h-3 w-3 mr-1.5" />
							View Details
						</Button>
						{canRollback && !isCurrent && onRollback && (
							<Button
								variant="outline"
								size="sm"
								disabled={isRollingBack}
								onClick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									onRollback(deployment.id);
								}}
								className="h-8 text-xs"
							>
								<Undo2
									className={`h-3 w-3 mr-1.5 ${isRollingBack ? "animate-spin" : ""}`}
								/>
								Rollback
							</Button>
						)}
						{canCancel && onCancel && (
							<Button
								variant="outline"
								size="sm"
								disabled={isCancelling}
								onClick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									onCancel(deployment.id);
								}}
								className="h-8 text-xs"
							>
								{isCancelling ? (
									<Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
								) : (
									<Ban className="h-3 w-3 mr-1.5" />
								)}
								Cancel
							</Button>
						)}
						{canRetry && onRetry && (
							<Button
								variant="outline"
								size="sm"
								disabled={isRetrying}
								onClick={(e) => {
									onRetry(deployment.id, e);
								}}
								className="h-8 text-xs"
							>
								<RotateCw
									className={`h-3 w-3 mr-1.5 ${isRetrying ? "animate-spin" : ""}`}
								/>
								Retry
							</Button>
						)}
					</div>
				</div>
			</div>
		</GlassContainer>
	);
}

export { statusConfig };
export type { Deployment, StatusType };
