"use client";

import {
	AlertCircle,
	ArrowUpRight,
	Ban,
	Check,
	Clock,
	ExternalLink,
	GitBranch,
	Globe,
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
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	cn,
	Duration,
	Time,
} from "@meetploy/storybook";

import type { Tag } from "@meetploy/storybook";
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
	return <span className="shrink-0 text-muted-foreground/40">·</span>;
}

function CardLinkIcon() {
	return (
		<ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground transition-all group-hover:text-foreground group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
	);
}

function TimingRow({
	at,
	start,
	end,
	live = false,
	className,
}: {
	at: string | null | undefined;
	start: string | null | undefined;
	end: string | null | undefined;
	live?: boolean;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"flex items-center gap-2 whitespace-nowrap text-xs text-muted-foreground",
				className,
			)}
		>
			<span className="inline-flex items-center gap-1">
				<Clock className="w-3.5 h-3.5 shrink-0 @max-3xs:hidden" />
				<Time timestamp={at} />
			</span>
			{(end || live) && (
				<>
					<MetaSeparator />
					<span
						className="inline-flex items-center gap-1"
						title={live ? "Build running for" : "Build duration"}
					>
						<Timer className="w-3.5 h-3.5 shrink-0 @max-3xs:hidden" />
						<Duration start={start} end={end} live={live} />
					</span>
				</>
			)}
		</div>
	);
}

function PreviewLink({
	href,
	label,
	icon: Icon,
}: {
	href: string;
	label: string;
	icon: ComponentType<{ className?: string }>;
}) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			title={label}
			aria-label={label}
			className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
		>
			<Icon className="w-3.5 h-3.5" />
		</a>
	);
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
	const cardTitle = isProduction ? "Production" : "Deployment";

	if (!deployment) {
		return (
			<Card className="min-h-48 flex flex-col">
				<CardHeader>
					<CardTitle className="truncate">{cardTitle}</CardTitle>
				</CardHeader>
				<CardContent className="flex-1 flex items-center">
					<p className="text-muted-foreground text-sm">No deployments yet</p>
				</CardContent>
			</Card>
		);
	}

	const commitUrl = getCommitUrl(repository, deployment.commitSha);
	const pullRequestUrl = deployment.prNumber
		? getPullRequestUrl(repository, deployment.prNumber)
		: null;
	const title = commitTitle(deployment.commitMessage);

	return (
		<Card className="min-h-48 flex flex-col">
			<CardHeader className="gap-2">
				<Link
					prefetch={true}
					href={deploymentHref(orgId, projectId, deployment.id)}
					className="group flex min-w-0 flex-1 items-center justify-between gap-2"
				>
					<CardTitle className="truncate">{cardTitle}</CardTitle>
					<CardLinkIcon />
				</Link>
			</CardHeader>
			<CardContent className="@container flex-1 flex flex-col gap-2 pt-2 min-w-0">
				<p
					className="truncate text-sm font-medium text-foreground"
					title={deployment.commitMessage ?? undefined}
				>
					{title ?? "No commit message"}
				</p>

				<div className="flex min-w-0 items-center gap-2 whitespace-nowrap text-xs font-mono text-muted-foreground">
					<span
						className="inline-flex min-w-0 items-center gap-1"
						title={deployment.branch}
					>
						<GitBranch className="w-3.5 h-3.5 shrink-0" />
						<span className="truncate">{deployment.branch}</span>
					</span>
					<MetaSeparator />
					<span className="inline-flex shrink-0 items-center gap-1">
						<GitCommit className="w-3.5 h-3.5" />
						{commitUrl ? (
							<a
								href={commitUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="text-teal-600 dark:text-teal-400 hover:underline"
							>
								{shortSha(deployment.commitSha)}
							</a>
						) : (
							shortSha(deployment.commitSha)
						)}
					</span>
					{!!deployment.prNumber && (
						<>
							<MetaSeparator />
							<span className="inline-flex shrink-0 items-center gap-1">
								<GitPullRequest className="w-3.5 h-3.5" />
								{pullRequestUrl ? (
									<a
										href={pullRequestUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="hover:text-foreground hover:underline"
									>
										#{deployment.prNumber}
									</a>
								) : (
									`#${String(deployment.prNumber)}`
								)}
							</span>
						</>
					)}
				</div>

				<div className="mt-auto flex items-center justify-between gap-2">
					<TimingRow
						at={deployment.completedAt ?? deployment.createdAt}
						start={deployment.startedAt ?? deployment.createdAt}
						end={deployment.completedAt}
						className="min-w-0"
					/>
					<div className="-mr-1 flex shrink-0 items-center">
						{branchUrl && (
							<PreviewLink
								href={branchUrl}
								label={`Open ${deployment.branch} preview`}
								icon={Globe}
							/>
						)}
						{commitPreviewUrl && (
							<PreviewLink
								href={commitPreviewUrl}
								label={`Open ${shortSha(deployment.commitSha)} preview`}
								icon={ExternalLink}
							/>
						)}
					</div>
				</div>
			</CardContent>
		</Card>
	);
}

interface LastBuildCardProps {
	orgId: string;
	projectId: string;
	deployment: DashboardDeployment | undefined;
}

export function LastBuildCard({
	orgId,
	projectId,
	deployment,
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
			className="group block min-w-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			<Card className="min-h-48 h-full flex flex-col transition-colors group-hover:ring-foreground/20 group-hover:dark:bg-white/[0.02] group-hover:bg-black/[0.01]">
				<CardHeader className="gap-2">
					<CardTitle className="truncate">Last Build</CardTitle>
					<CardLinkIcon />
				</CardHeader>
				<CardContent className="@container flex-1 flex flex-col gap-2 pt-2 min-w-0">
					<div className="flex min-w-0 items-center gap-3">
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
						<div className="flex min-w-0 flex-col">
							<span
								className={cn(
									"truncate text-lg font-semibold leading-tight",
									style.text,
								)}
							>
								{getStatusDisplay(deployment.status).label}
							</span>
							<TimingRow
								at={
									inProgress
										? (deployment.startedAt ?? deployment.createdAt)
										: (deployment.completedAt ?? deployment.createdAt)
								}
								start={deployment.startedAt ?? deployment.createdAt}
								end={deployment.completedAt}
								live={inProgress}
							/>
						</div>
					</div>

					<p
						className="truncate text-sm text-foreground"
						title={deployment.commitMessage ?? undefined}
					>
						{title ?? "No commit message"}
					</p>
					<div className="flex min-w-0 items-center gap-2 whitespace-nowrap text-xs font-mono text-muted-foreground">
						<span
							className="inline-flex min-w-0 items-center gap-1"
							title={deployment.branch}
						>
							<GitBranch className="w-3.5 h-3.5 shrink-0" />
							<span className="truncate">{deployment.branch}</span>
						</span>
						<MetaSeparator />
						<span className="inline-flex shrink-0 items-center gap-1">
							<GitCommit className="w-3.5 h-3.5" />
							{shortSha(deployment.commitSha)}
						</span>
						{!!deployment.prNumber && (
							<>
								<MetaSeparator />
								<span className="inline-flex shrink-0 items-center gap-1">
									<GitPullRequest className="w-3.5 h-3.5" />#
									{deployment.prNumber}
								</span>
							</>
						)}
					</div>

					{errorMessage && (
						<div
							className="mt-auto flex min-w-0 items-center gap-2 rounded-md border border-red-500/20 bg-red-500/5 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-400"
							title={errorMessage}
						>
							<AlertCircle className="w-3.5 h-3.5 shrink-0" />
							<span className="truncate">{errorMessage}</span>
						</div>
					)}
				</CardContent>
			</Card>
		</Link>
	);
}
