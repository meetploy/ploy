"use client";

import {
	AlertCircle,
	ArrowUpRight,
	Ban,
	Check,
	Clock,
	ExternalLink,
	GitBranch,
	GitCommit,
	GitPullRequest,
	Loader2,
	Timer,
	X,
} from "lucide-react";
import Link from "next/link";

import { getStatusDisplay, isDeploymentInProgress } from "@/lib/status-utils";

import {
	getCommitUrl,
	getPullRequestUrl,
	type ProviderRepositoryLike,
} from "@meetploy/shared";
import {
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	cn,
	Duration,
	Tag,
	Time,
} from "@meetploy/storybook";

import type { ComponentProps, ComponentType } from "react";

export interface DashboardDeployment {
	id: string;
	status: string;
	branch: string;
	sanitizedBranch: string;
	commitSha: string;
	commitMessage: string | null;
	createdAt: string;
	startedAt?: string | null;
	completedAt?: string | null;
	errorMessage?: string | null;
	prNumber?: number | null;
}

type TagVariant = NonNullable<ComponentProps<typeof Tag>["variant"]>;

interface DeploymentStatusStyle {
	icon: ComponentType<{ className?: string }>;
	text: string;
	background: string;
	tag: TagVariant;
	spin?: boolean;
}

export function getDeploymentStatusStyle(
	status: string,
): DeploymentStatusStyle {
	switch (status) {
		case "success":
			return {
				icon: Check,
				text: "text-emerald-600 dark:text-emerald-400",
				background: "bg-emerald-500/15",
				tag: "success",
			};
		case "failure":
			return {
				icon: X,
				text: "text-red-600 dark:text-red-400",
				background: "bg-red-500/15",
				tag: "error",
			};
		case "timeout":
			return {
				icon: Timer,
				text: "text-orange-600 dark:text-orange-400",
				background: "bg-orange-500/15",
				tag: "orange",
			};
		case "canceled":
			return {
				icon: Ban,
				text: "text-muted-foreground",
				background: "bg-muted",
				tag: "default",
			};
		case "pending":
			return {
				icon: Clock,
				text: "text-blue-600 dark:text-blue-400",
				background: "bg-blue-500/15",
				tag: "blue",
			};
		default:
			return {
				icon: Loader2,
				text: "text-amber-600 dark:text-amber-400",
				background: "bg-amber-500/15",
				tag: "warning",
				spin: true,
			};
	}
}

function deploymentHref(orgId: string, projectId: string, id: string) {
	return `/dashboard/${orgId}/${projectId}/deployments/${id}`;
}

function shortSha(sha: string) {
	return sha.substring(0, 7);
}

function commitTitle(message: string | null) {
	return message?.split("\n")[0]?.trim() || null;
}

function MetaSeparator() {
	return <span className="text-muted-foreground/40">·</span>;
}

interface CurrentDeploymentCardProps {
	orgId: string;
	projectId: string;
	deployment: DashboardDeployment | undefined;
	isProduction: boolean;
	repository: ProviderRepositoryLike | null | undefined;
	branchUrl: string | null;
	commitPreviewUrl: string | null;
}

export function CurrentDeploymentCard({
	orgId,
	projectId,
	deployment,
	isProduction,
	repository,
	branchUrl,
	commitPreviewUrl,
}: CurrentDeploymentCardProps) {
	const commitUrl = deployment
		? getCommitUrl(repository, deployment.commitSha)
		: null;
	const pullRequestUrl = deployment?.prNumber
		? getPullRequestUrl(repository, deployment.prNumber)
		: null;
	const title = commitTitle(deployment?.commitMessage ?? null);
	const deployedAt = deployment?.completedAt ?? deployment?.createdAt;

	return (
		<Card className="min-h-48 flex flex-col">
			<CardHeader>
				<div className="flex items-center gap-3">
					<CardTitle>Current Deployment</CardTitle>
					{isProduction && <Tag variant="success">Production</Tag>}
				</div>
				{deployment && (
					<Button
						variant="ghost"
						size="sm"
						className="-mr-2 text-muted-foreground"
						render={
							<Link
								prefetch={true}
								href={deploymentHref(orgId, projectId, deployment.id)}
							/>
						}
					>
						Details
						<ArrowUpRight className="ml-1 h-4 w-4" />
					</Button>
				)}
			</CardHeader>
			<CardContent className="flex-1 flex flex-col gap-3 pt-2">
				{deployment ? (
					<>
						<p
							className="text-sm font-medium text-foreground line-clamp-1"
							title={deployment.commitMessage ?? undefined}
						>
							{title ?? "No commit message"}
						</p>

						<div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
							<span className="inline-flex items-center gap-1.5 min-w-0">
								<GitBranch className="w-4 h-4 shrink-0 text-muted-foreground" />
								<span className="font-mono text-foreground truncate">
									{deployment.branch}
								</span>
							</span>
							<span className="inline-flex items-center gap-1.5">
								<GitCommit className="w-4 h-4 text-muted-foreground" />
								{commitUrl ? (
									<a
										href={commitUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="font-mono text-teal-600 dark:text-teal-400 hover:underline"
									>
										{shortSha(deployment.commitSha)}
									</a>
								) : (
									<span className="font-mono text-muted-foreground">
										{shortSha(deployment.commitSha)}
									</span>
								)}
							</span>
							{!!deployment.prNumber &&
								(pullRequestUrl ? (
									<a
										href={pullRequestUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										<Tag variant="purple" icon={<GitPullRequest />}>
											#{deployment.prNumber}
										</Tag>
									</a>
								) : (
									<Tag variant="purple" icon={<GitPullRequest />}>
										#{deployment.prNumber}
									</Tag>
								))}
						</div>

						<div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
							<span>
								Deployed <Time timestamp={deployedAt} />
							</span>
							{deployment.completedAt && (
								<>
									<MetaSeparator />
									<span>
										Built in{" "}
										<Duration
											start={deployment.startedAt ?? deployment.createdAt}
											end={deployment.completedAt}
										/>
									</span>
								</>
							)}
							{(branchUrl || commitPreviewUrl) && <MetaSeparator />}
							{branchUrl && (
								<a
									href={branchUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1 hover:text-foreground transition-colors"
								>
									Branch URL
									<ExternalLink className="w-3 h-3" />
								</a>
							)}
							{commitPreviewUrl && (
								<a
									href={commitPreviewUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1 hover:text-foreground transition-colors"
								>
									Commit URL
									<ExternalLink className="w-3 h-3" />
								</a>
							)}
						</div>
					</>
				) : (
					<p className="text-muted-foreground text-sm">No deployments yet</p>
				)}
			</CardContent>
		</Card>
	);
}

interface LastBuildCardProps {
	orgId: string;
	projectId: string;
	deployment: DashboardDeployment | undefined;
	isProduction: boolean;
}

export function LastBuildCard({
	orgId,
	projectId,
	deployment,
	isProduction,
}: LastBuildCardProps) {
	if (!deployment) {
		return (
			<Card className="min-h-48 flex flex-col">
				<CardHeader>
					<CardTitle>Last Build</CardTitle>
				</CardHeader>
				<CardContent className="flex-1 flex items-center">
					<p className="text-muted-foreground text-sm">No builds yet</p>
				</CardContent>
			</Card>
		);
	}

	const style = getDeploymentStatusStyle(deployment.status);
	const StatusIcon = style.icon;
	const inProgress = isDeploymentInProgress(deployment.status);
	const title = commitTitle(deployment.commitMessage);
	const errorMessage =
		deployment.status === "failure" || deployment.status === "timeout"
			? deployment.errorMessage
			: null;

	return (
		<Link
			prefetch={true}
			href={deploymentHref(orgId, projectId, deployment.id)}
			aria-label={`View build ${shortSha(deployment.commitSha)}`}
			className="group block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			<Card className="min-h-48 h-full flex flex-col transition-colors group-hover:ring-foreground/20 group-hover:dark:bg-white/[0.02] group-hover:bg-black/[0.01]">
				<CardHeader>
					<CardTitle>Last Build</CardTitle>
					<span className="inline-flex items-center gap-1 text-sm text-muted-foreground group-hover:text-foreground transition-colors">
						{inProgress ? "View logs" : "View build"}
						<ArrowUpRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
					</span>
				</CardHeader>
				<CardContent className="flex-1 flex flex-col gap-3 pt-2">
					<div className="flex items-center gap-3">
						<div
							className={cn(
								"w-8 h-8 shrink-0 rounded-full flex items-center justify-center",
								style.background,
							)}
						>
							<StatusIcon
								className={cn(
									"w-4 h-4",
									style.text,
									style.spin && "animate-spin",
								)}
							/>
						</div>
						<div className="flex flex-col min-w-0">
							<div className="flex items-center gap-2">
								<span className={cn("text-lg font-semibold", style.text)}>
									{getStatusDisplay(deployment.status).label}
								</span>
								{isProduction && <Tag variant="success">Production</Tag>}
							</div>
							<span className="text-xs text-muted-foreground">
								{inProgress ? "Started" : "Finished"}{" "}
								<Time
									timestamp={
										inProgress
											? (deployment.startedAt ?? deployment.createdAt)
											: (deployment.completedAt ?? deployment.createdAt)
									}
								/>
								{(deployment.completedAt || inProgress) && (
									<>
										{" "}
										<MetaSeparator /> {inProgress ? "running for " : "took "}
										<Duration
											start={deployment.startedAt ?? deployment.createdAt}
											end={deployment.completedAt}
											live={inProgress}
										/>
									</>
								)}
							</span>
						</div>
					</div>

					<div className="flex flex-col gap-1.5 min-w-0">
						<p
							className="text-sm text-foreground line-clamp-1"
							title={deployment.commitMessage ?? undefined}
						>
							{title ?? "No commit message"}
						</p>
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground font-mono">
							<span className="inline-flex items-center gap-1 min-w-0">
								<GitBranch className="w-3.5 h-3.5 shrink-0" />
								<span className="truncate">{deployment.branch}</span>
							</span>
							<MetaSeparator />
							<span className="inline-flex items-center gap-1">
								<GitCommit className="w-3.5 h-3.5" />
								{shortSha(deployment.commitSha)}
							</span>
							{!!deployment.prNumber && (
								<>
									<MetaSeparator />
									<span className="inline-flex items-center gap-1">
										<GitPullRequest className="w-3.5 h-3.5" />#
										{deployment.prNumber}
									</span>
								</>
							)}
						</div>
					</div>

					{errorMessage && (
						<div
							className="mt-auto flex items-start gap-2 rounded-md border border-red-500/20 bg-red-500/5 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-400"
							title={errorMessage}
						>
							<AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
							<span className="line-clamp-1 break-all">{errorMessage}</span>
						</div>
					)}
				</CardContent>
			</Card>
		</Link>
	);
}
