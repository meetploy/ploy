"use client";

import { formatDistanceToNow } from "date-fns";
import {
	Github,
	GitCommit,
	Settings,
	ExternalLink,
	AlertTriangle,
	GitBranch,
	Activity,
	Users,
	Eye,
	BarChart3,
	Plus,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { CreateDeploymentDialog } from "@/components/dashboard/create-deployment-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/lib/components/alert";
import { Button } from "@/lib/components/button";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { getStatusDisplay } from "@/lib/status-utils";

import {
	GlassCard as Card,
	GlassCardContent as CardContent,
	GlassCardDescription as CardDescription,
	GlassCardHeader as CardHeader,
	GlassCardTitle as CardTitle,
} from "@meetploy/storybook";

import type { Project, Repository } from "@/lib/types";

interface DashboardContentProps {
	orgId: string;
	projectId: string;
	project: Project | null;
	repository: Repository | null;
	hasInstallation: boolean | null;
	deployments: Array<{
		id: string;
		status: string;
		branch: string;
		sanitizedBranch: string;
		commitSha: string;
		commitMessage: string | null;
		createdAt: string;
		prNumber?: number | null;
		repository?: {
			id: string;
			name: string;
			fullName: string;
		} | null;
	}> | null;
}

export function DashboardContent({
	orgId,
	projectId,
	project,
	repository: initialRepository,
	hasInstallation: initialHasInstallation,
	deployments: initialDeployments,
}: DashboardContentProps) {
	const api = useApi();
	const config = useAppConfig();
	const [isCreateDeploymentOpen, setIsCreateDeploymentOpen] = useState(false);

	const repositoryId = project?.repositoryId;
	const deploymentUrl = project?.deploymentUrl;
	const protocol =
		process.env.NEXT_PUBLIC_USE_LOCAL === "true" ? "http" : "https";
	const fullDeploymentUrl = deploymentUrl
		? `${protocol}://${deploymentUrl}.${config.customDomain}`
		: null;

	const { data: repositoryData } = api.useQuery(
		"get",
		"/repositories/{repositoryId}",
		{
			params: {
				path: {
					repositoryId: repositoryId || "",
				},
			},
		},
		{
			enabled: !!repositoryId,
		},
	);

	const repository = repositoryData?.repository ?? initialRepository;

	const { data: installationData } = api.useQuery(
		"get",
		"/repositories/{repositoryId}/installation",
		{
			params: {
				path: {
					repositoryId: repositoryId || "",
				},
			},
		},
		{
			enabled: !!repositoryId,
		},
	);

	const hasInstallation =
		installationData?.hasInstallation ?? initialHasInstallation;

	const installationDeleted = installationData?.installation?.deleted ?? false;

	const { data: deploymentsData, refetch: refetchDeployments } = api.useQuery(
		"get",
		"/deployments",
		{
			params: {
				query: {
					projectId: projectId || "",
					limit: "3",
				},
			},
		},
		{
			enabled: !!projectId,
			refetchInterval: 5000,
		},
	);

	const { data: customDomainsData } = api.useQuery(
		"get",
		"/custom-domains/{projectId}",
		{
			params: {
				path: {
					projectId: projectId || "",
				},
			},
		},
		{
			enabled: !!projectId,
		},
	);

	const verifiedCustomDomain = customDomainsData?.domains?.find(
		(d) => d.verified && repository && d.branch === repository.defaultBranch,
	);

	const { data: analyticsSummaryData, isLoading: analyticsLoading } =
		api.useQuery(
			"get",
			"/projects/{id}/analytics/summary",
			{
				params: {
					path: { id: projectId },
					query: { timeRange: "24h" },
				},
			},
			{
				enabled: !!projectId,
			},
		);

	const analyticsSummary = analyticsSummaryData?.summary;

	const deployments = deploymentsData?.deployments ?? initialDeployments ?? [];
	const lastDeployment = deployments[0];
	const lastBuildTime = lastDeployment
		? formatDistanceToNow(new Date(lastDeployment.createdAt), {
				addSuffix: true,
			})
		: "Never";
	const lastBuildStatus = lastDeployment?.status || "N/A";

	const currentDeployment = project?.latestDeploymentId
		? deployments.find((d) => d.id === project.latestDeploymentId) ||
			lastDeployment
		: lastDeployment;

	const isProduction = currentDeployment?.id === project?.latestDeploymentId;

	return (
		<div className="flex flex-col">
			<CreateDeploymentDialog
				isOpen={isCreateDeploymentOpen}
				setIsOpen={setIsCreateDeploymentOpen}
				projectId={projectId}
				onDeploymentCreated={() => {
					refetchDeployments();
				}}
			/>
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight dark:text-white text-gray-900">
							Dashboard
						</h1>
						<p className="text-sm dark:text-gray-400 text-gray-500 mt-1">
							Manage your projects and connected repositories
						</p>
					</div>
					<div className="flex items-center space-x-2">
						<Button
							size="sm"
							variant="outline"
							onClick={() => setIsCreateDeploymentOpen(true)}
						>
							<Plus className="h-4 w-4 mr-1" />
							Create Deployment
						</Button>
						{fullDeploymentUrl && (
							<Button asChild>
								<a
									href={fullDeploymentUrl}
									target="_blank"
									rel="noopener noreferrer"
								>
									<ExternalLink className="mr-2 h-4 w-4" />
									Visit Site
								</a>
							</Button>
						)}
					</div>
				</div>

				{!repositoryId && (
					<Alert>
						<AlertTriangle className="h-4 w-4" />
						<AlertTitle>No Repository Connected</AlertTitle>
						<AlertDescription>
							This project is not connected to a GitHub repository. Connect a
							repository to enable syncing.
						</AlertDescription>
					</Alert>
				)}

				{repositoryId && hasInstallation === false && (
					<Card className="border-yellow-500 bg-yellow-50 dark:bg-yellow-950">
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<AlertTriangle className="h-5 w-5 text-yellow-600" />
								GitHub App Installation Required
							</CardTitle>
							<CardDescription className="text-yellow-800 dark:text-yellow-200">
								To enable automatic syncing, you need to install the Ploy GitHub
								App on this repository.
							</CardDescription>
						</CardHeader>
						<CardContent className="space-y-4">
							<div className="text-sm text-yellow-800 dark:text-yellow-200">
								<p className="mb-2">The GitHub App allows Ploy to:</p>
								<ul className="list-disc list-inside space-y-1">
									<li>Automatically sync your files</li>
									<li>Trigger builds when you push changes</li>
									<li>Monitor repository events for updates</li>
								</ul>
							</div>
							<Button asChild>
								<a
									href={`https://github.com/apps/${config.githubAppName}/installations/new`}
									target="_blank"
									rel="noopener noreferrer"
								>
									<Github className="mr-2 h-4 w-4" />
									Install GitHub App
								</a>
							</Button>
						</CardContent>
					</Card>
				)}

				{repositoryId && installationDeleted && (
					<Alert variant="destructive">
						<AlertTriangle className="h-4 w-4" />
						<AlertTitle>GitHub App Installation Deleted</AlertTitle>
						<AlertDescription>
							The GitHub App installation for this repository has been deleted.
							To resume automatic syncing and deployments, please reinstall the
							app in your{" "}
							<a
								href={`https://github.com/apps/${config.githubAppName}/installations/new`}
								target="_blank"
								rel="noopener noreferrer"
								className="underline"
							>
								GitHub settings
							</a>
							.
						</AlertDescription>
					</Alert>
				)}

				{repository?.status === "removed" && (
					<Alert variant="destructive">
						<AlertTriangle className="h-4 w-4" />
						<AlertTitle>Repository Access Removed</AlertTitle>
						<AlertDescription>
							This repository has been removed from your GitHub App
							installation. Updates will no longer be synced. Please reconnect
							the repository in your{" "}
							<a
								href="https://github.com/settings/installations"
								target="_blank"
								rel="noopener noreferrer"
								className="underline"
							>
								GitHub settings
							</a>{" "}
							to resume syncing.
						</AlertDescription>
					</Alert>
				)}

				<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3 min-w-0">
					<Card className="min-w-0 overflow-hidden">
						<CardHeader>
							<CardTitle>Live URLs</CardTitle>
							<ExternalLink className="dark:text-gray-400 text-gray-500 h-4 w-4 flex-shrink-0" />
						</CardHeader>
						<CardContent className="min-w-0">
							{fullDeploymentUrl || verifiedCustomDomain ? (
								<div className="space-y-2 min-w-0">
									{fullDeploymentUrl && (
										<a
											href={fullDeploymentUrl}
											target="_blank"
											rel="noopener noreferrer"
											className="text-blue-500 hover:underline break-words block text-sm"
										>
											{fullDeploymentUrl}
										</a>
									)}
									{verifiedCustomDomain && (
										<a
											href={`${protocol}://${verifiedCustomDomain.domain}`}
											target="_blank"
											rel="noopener noreferrer"
											className="text-blue-500 hover:underline break-all block text-sm"
										>
											{protocol}://{verifiedCustomDomain.domain}
										</a>
									)}
								</div>
							) : (
								<p className="dark:text-gray-400 text-gray-500 text-sm">
									No deployment URL available
								</p>
							)}
						</CardContent>
					</Card>

					<Card className="min-w-0 overflow-hidden">
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								Current Deployment
								{isProduction && (
									<span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
										Production
									</span>
								)}
							</CardTitle>
							<GitBranch className="dark:text-gray-400 text-gray-500 h-4 w-4 flex-shrink-0" />
						</CardHeader>
						<CardContent className="min-w-0">
							{currentDeployment ? (
								<div className="space-y-2 min-w-0 overflow-hidden">
									<div className="flex items-center gap-2 min-w-0">
										<GitBranch className="h-3 w-3 dark:text-gray-400 text-gray-500 flex-shrink-0" />
										<span className="text-sm font-medium truncate dark:text-white text-gray-900">
											{currentDeployment.branch}
										</span>
										{deploymentUrl && (
											<a
												href={`${protocol}://${deploymentUrl}---${currentDeployment.sanitizedBranch}.${config.customDomain}`}
												target="_blank"
												rel="noopener noreferrer"
												className="dark:text-gray-400 text-gray-500 hover:text-blue-500 transition-colors flex-shrink-0"
												title="View branch deployment"
											>
												<ExternalLink className="h-3 w-3" />
											</a>
										)}
									</div>
									<div className="flex items-center gap-2 min-w-0">
										<GitCommit className="h-3 w-3 dark:text-gray-400 text-gray-500 flex-shrink-0" />
										{repository?.url ? (
											<a
												href={`${repository.url}/commit/${currentDeployment.commitSha}`}
												target="_blank"
												rel="noopener noreferrer"
												className="text-sm font-mono text-blue-500 hover:underline flex-shrink-0"
											>
												{currentDeployment.commitSha.substring(0, 7)}
											</a>
										) : (
											<span className="text-sm font-mono dark:text-gray-400 text-gray-500 flex-shrink-0">
												{currentDeployment.commitSha.substring(0, 7)}
											</span>
										)}
										{deploymentUrl && (
											<a
												href={`${protocol}://${deploymentUrl}--${currentDeployment.commitSha.substring(0, 7)}.${config.customDomain}`}
												target="_blank"
												rel="noopener noreferrer"
												className="dark:text-gray-400 text-gray-500 hover:text-blue-500 transition-colors flex-shrink-0"
												title="View SHA preview deployment"
											>
												<ExternalLink className="h-3 w-3" />
											</a>
										)}
									</div>
									{currentDeployment.commitMessage && (
										<p
											className="text-xs dark:text-gray-400 text-gray-500 truncate w-full"
											title={currentDeployment.commitMessage}
										>
											{currentDeployment.commitMessage}
										</p>
									)}
								</div>
							) : (
								<p className="dark:text-gray-400 text-gray-500 text-sm">
									No deployments yet
								</p>
							)}
						</CardContent>
					</Card>

					<Card className="min-w-0 overflow-hidden">
						<CardHeader>
							<CardTitle>Last Build</CardTitle>
							<GitCommit className="dark:text-gray-400 text-gray-500 h-4 w-4 flex-shrink-0" />
						</CardHeader>
						<CardContent className="min-w-0">
							<div className="text-2xl font-bold dark:text-white text-gray-900">
								{lastDeployment
									? (() => {
											const statusDisplay = getStatusDisplay(lastBuildStatus);
											return (
												<span className={statusDisplay.color}>
													{statusDisplay.icon} {statusDisplay.label}
												</span>
											);
										})()
									: "Never"}
							</div>
							<p className="dark:text-gray-400 text-gray-500 text-xs">
								{lastDeployment ? lastBuildTime : "No builds yet"}
							</p>
						</CardContent>
					</Card>
				</div>

				<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3 min-w-0">
					<Card className="min-w-0 overflow-hidden">
						<CardHeader>
							<CardTitle>Quick Actions</CardTitle>
							<CardDescription>Get started with Ploy</CardDescription>
						</CardHeader>
						<CardContent className="space-y-2 min-w-0">
							<Button
								variant="outline"
								className="w-full justify-start"
								onClick={() => setIsCreateDeploymentOpen(true)}
							>
								<Plus className="mr-2 h-4 w-4" />
								Create Deployment
							</Button>
							{fullDeploymentUrl && (
								<Button
									asChild
									variant="outline"
									className="w-full justify-start"
								>
									<a
										href={fullDeploymentUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										<ExternalLink className="mr-2 h-4 w-4" />
										Visit Site
									</a>
								</Button>
							)}
							{repository?.url && (
								<Button
									asChild
									variant="outline"
									className="w-full justify-start"
								>
									<a
										href={repository.url}
										target="_blank"
										rel="noopener noreferrer"
									>
										<Github className="mr-2 h-4 w-4" />
										View Repository
									</a>
								</Button>
							)}
							<Button
								asChild
								variant="outline"
								className="w-full justify-start"
							>
								<Link href={`/dashboard/${orgId}/${projectId}/deployments`}>
									<GitCommit className="mr-2 h-4 w-4" />
									View All Deployments
								</Link>
							</Button>
							<Button
								asChild
								variant="outline"
								className="w-full justify-start"
							>
								<Link href={`/dashboard/${orgId}/${projectId}/settings`}>
									<Settings className="mr-2 h-4 w-4" />
									Project Settings
								</Link>
							</Button>
						</CardContent>
					</Card>

					<Card className="min-w-0 overflow-hidden">
						<CardHeader>
							<CardTitle>Recent Deployments</CardTitle>
							<CardDescription>
								Latest builds from your connected repository
							</CardDescription>
						</CardHeader>
						<CardContent className="min-w-0">
							{deployments.length === 0 ? (
								<div className="flex items-center justify-center h-32 dark:text-gray-400 text-gray-500">
									No deployments yet
								</div>
							) : (
								<div className="space-y-3">
									{deployments.map((deployment) => {
										const statusDisplay = getStatusDisplay(deployment.status);
										const isCurrent =
											deployment.id === project?.latestDeploymentId;
										return (
											<Link
												key={deployment.id}
												href={`/dashboard/${orgId}/${projectId}/deployments/${deployment.id}`}
												className={`block rounded-lg border p-3 transition-colors hover:bg-accent ${
													isCurrent
														? "bg-green-50/50 dark:bg-green-950/20 border-green-500/30"
														: "bg-card"
												}`}
											>
												<div className="space-y-2 min-w-0 overflow-hidden w-full">
													<div className="flex items-center justify-between gap-2 min-w-0">
														<div className="flex items-center gap-2 flex-1 min-w-0 overflow-hidden">
															<span
																className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-semibold flex-shrink-0 ${statusDisplay.color}`}
															>
																<span>{statusDisplay.icon}</span>
																{statusDisplay.label}
															</span>
															{isCurrent && (
																<span
																	className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-semibold flex-shrink-0 ${getStatusDisplay("success").color}`}
																>
																	Production
																</span>
															)}
															<span className="text-xs dark:text-gray-400 text-gray-500 truncate">
																{deployment.branch}
															</span>
															<span className="text-xs font-mono dark:text-gray-400 text-gray-500 flex-shrink-0">
																{deployment.commitSha.substring(0, 7)}
															</span>
															{deployment.prNumber && deployment.repository && (
																<span className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-semibold bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200 flex-shrink-0">
																	PR #{deployment.prNumber}
																</span>
															)}
														</div>
														<span className="text-xs dark:text-gray-400 text-gray-500 whitespace-nowrap flex-shrink-0">
															{formatDistanceToNow(
																new Date(deployment.createdAt),
																{ addSuffix: true },
															)}
														</span>
													</div>
													{deployment.commitMessage && (
														<p
															className="text-xs dark:text-gray-400 text-gray-500 truncate w-full"
															title={deployment.commitMessage}
														>
															{deployment.commitMessage}
														</p>
													)}
												</div>
											</Link>
										);
									})}
								</div>
							)}
						</CardContent>
					</Card>

					<Card className="min-w-0 overflow-hidden">
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<BarChart3 className="h-5 w-5" />
								Analytics Overview
							</CardTitle>
							<CardDescription>Last 24 hours</CardDescription>
						</CardHeader>
						<CardContent className="min-w-0">
							{analyticsLoading ? (
								<div className="flex items-center justify-center h-32 dark:text-gray-400 text-gray-500">
									Loading...
								</div>
							) : (
								<div className="space-y-4">
									<div className="grid grid-cols-3 gap-4">
										<div className="text-center">
											<div className="flex items-center justify-center mb-1">
												<Activity className="h-4 w-4 dark:text-gray-400 text-gray-500" />
											</div>
											<p className="text-2xl font-bold dark:text-white text-gray-900">
												{analyticsSummary?.totalRequests?.toLocaleString() ||
													"0"}
											</p>
											<p className="text-xs dark:text-gray-400 text-gray-500">
												Requests
											</p>
										</div>
										<div className="text-center">
											<div className="flex items-center justify-center mb-1">
												<Users className="h-4 w-4 text-blue-500" />
											</div>
											<p className="text-2xl font-bold dark:text-white text-gray-900">
												{analyticsSummary?.uniqueVisitors?.toLocaleString() ||
													"0"}
											</p>
											<p className="text-xs dark:text-gray-400 text-gray-500">
												Visitors
											</p>
										</div>
										<div className="text-center">
											<div className="flex items-center justify-center mb-1">
												<Eye className="h-4 w-4 text-green-500" />
											</div>
											<p className="text-2xl font-bold dark:text-white text-gray-900">
												{analyticsSummary?.pageviews?.toLocaleString() || "0"}
											</p>
											<p className="text-xs dark:text-gray-400 text-gray-500">
												Pageviews
											</p>
										</div>
									</div>
									<Button asChild variant="outline" className="w-full">
										<Link href={`/dashboard/${orgId}/${projectId}/analytics`}>
											<BarChart3 className="mr-2 h-4 w-4" />
											View Analytics
										</Link>
									</Button>
								</div>
							)}
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
