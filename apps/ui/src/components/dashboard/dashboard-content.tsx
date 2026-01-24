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
	Layers,
	Check,
	X,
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
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	GlassContainer,
	Tag,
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

	const quickActions = [
		{
			icon: Plus,
			label: "Create Deployment",
			onClick: () => setIsCreateDeploymentOpen(true),
		},
		...(fullDeploymentUrl
			? [
					{
						icon: ExternalLink,
						label: "Visit Site",
						href: fullDeploymentUrl,
						external: true,
					},
				]
			: []),
		...(repository?.url
			? [
					{
						icon: Github,
						label: "View Repository",
						href: repository.url,
						external: true,
					},
				]
			: []),
		{
			icon: Layers,
			label: "View All Deployments",
			href: `/dashboard/${orgId}/${projectId}/deployments`,
		},
		{
			icon: Settings,
			label: "Project Settings",
			href: `/dashboard/${orgId}/${projectId}/settings`,
		},
	];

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

			{/* Dashboard Header */}
			<div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8 pt-6">
				<div>
					<h1 className="text-3xl font-bold dark:text-white text-gray-900 mb-1">
						Dashboard
					</h1>
					<p className="text-muted-foreground">
						Manage your projects and connected repositories
					</p>
				</div>
				<div className="flex items-center gap-3">
					<Button
						variant="outline"
						onClick={() => setIsCreateDeploymentOpen(true)}
					>
						<Plus className="h-4 w-4 mr-2" />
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

			{/* Alerts */}
			<div className="space-y-4 mb-6">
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
					<Card className="border-yellow-500/50 dark:bg-yellow-950/20 bg-yellow-50/50">
						<CardHeader>
							<CardTitle className="flex items-center gap-2 text-yellow-600 dark:text-yellow-400">
								<AlertTriangle className="h-5 w-5" />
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
			</div>

			{/* Dashboard Grid */}
			<div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
				{/* Row 1 - Status Cards */}
				<Card className="h-48 flex flex-col">
					<CardHeader>
						<CardTitle>Live URLs</CardTitle>
						<Button variant="ghost" size="icon" asChild>
							<a
								href={fullDeploymentUrl || "#"}
								target="_blank"
								rel="noopener noreferrer"
							>
								<ExternalLink className="h-4 w-4" />
							</a>
						</Button>
					</CardHeader>
					<CardContent className="flex-1 flex items-center">
						{fullDeploymentUrl || verifiedCustomDomain ? (
							<div className="space-y-2">
								{fullDeploymentUrl && (
									<a
										href={fullDeploymentUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="text-blue-500 hover:text-blue-400 transition-colors text-sm break-all block"
									>
										{fullDeploymentUrl}
									</a>
								)}
								{verifiedCustomDomain && (
									<a
										href={`${protocol}://${verifiedCustomDomain.domain}`}
										target="_blank"
										rel="noopener noreferrer"
										className="text-blue-500 hover:text-blue-400 transition-colors text-sm break-all block"
									>
										{protocol}://{verifiedCustomDomain.domain}
									</a>
								)}
							</div>
						) : (
							<p className="text-muted-foreground text-sm">
								No deployment URL available
							</p>
						)}
					</CardContent>
				</Card>

				<Card className="h-48 flex flex-col">
					<CardHeader>
						<div className="flex items-center gap-3">
							<CardTitle>Current Deployment</CardTitle>
							{isProduction && <Tag variant="success">Production</Tag>}
						</div>
						<Button variant="ghost" size="icon" asChild>
							<Link
								href={`/dashboard/${orgId}/${projectId}/deployments/${currentDeployment?.id || ""}`}
							>
								<GitBranch className="h-4 w-4" />
							</Link>
						</Button>
					</CardHeader>
					<CardContent className="flex-1">
						{currentDeployment ? (
							<div className="space-y-3">
								<div className="flex items-center gap-2 text-sm">
									<GitBranch className="w-4 h-4 text-muted-foreground" />
									<span className="dark:text-white text-gray-900 font-medium">
										{currentDeployment.branch}
									</span>
									{deploymentUrl && (
										<a
											href={`${protocol}://${deploymentUrl}---${currentDeployment.sanitizedBranch}.${config.customDomain}`}
											target="_blank"
											rel="noopener noreferrer"
											className="text-muted-foreground hover:text-blue-500 transition-colors"
										>
											<ExternalLink className="w-3 h-3" />
										</a>
									)}
								</div>

								<div className="flex items-center gap-2 text-sm">
									<GitCommit className="w-4 h-4 text-muted-foreground" />
									{repository?.url ? (
										<a
											href={`${repository.url}/commit/${currentDeployment.commitSha}`}
											target="_blank"
											rel="noopener noreferrer"
											className="text-teal-500 font-mono hover:underline"
										>
											{currentDeployment.commitSha.substring(0, 7)}
										</a>
									) : (
										<span className="text-muted-foreground font-mono">
											{currentDeployment.commitSha.substring(0, 7)}
										</span>
									)}
									{deploymentUrl && (
										<a
											href={`${protocol}://${deploymentUrl}--${currentDeployment.commitSha.substring(0, 7)}.${config.customDomain}`}
											target="_blank"
											rel="noopener noreferrer"
											className="text-muted-foreground hover:text-blue-500 transition-colors"
										>
											<ExternalLink className="w-3 h-3" />
										</a>
									)}
								</div>

								{currentDeployment.commitMessage && (
									<p
										className="text-sm text-muted-foreground line-clamp-2"
										title={currentDeployment.commitMessage}
									>
										{currentDeployment.commitMessage}
									</p>
								)}
							</div>
						) : (
							<p className="text-muted-foreground text-sm">
								No deployments yet
							</p>
						)}
					</CardContent>
				</Card>

				<Card className="h-48 flex flex-col">
					<CardHeader>
						<CardTitle>Last Build</CardTitle>
						<Button variant="ghost" size="icon" asChild>
							<Link href={`/dashboard/${orgId}/${projectId}/deployments`}>
								<Settings className="h-4 w-4" />
							</Link>
						</Button>
					</CardHeader>
					<CardContent className="flex-1 flex flex-col justify-center">
						{lastDeployment ? (
							<>
								<div className="flex items-center gap-3 mb-2">
									<div
										className={`w-8 h-8 rounded-full flex items-center justify-center ${
											lastBuildStatus === "success"
												? "bg-green-500/20"
												: lastBuildStatus === "failed"
													? "bg-red-500/20"
													: "bg-yellow-500/20"
										}`}
									>
										{lastBuildStatus === "success" ? (
											<Check className="w-5 h-5 text-green-500" />
										) : lastBuildStatus === "failed" ? (
											<X className="w-5 h-5 text-red-500" />
										) : (
											<Activity className="w-5 h-5 text-yellow-500" />
										)}
									</div>
									<span
										className={`text-xl font-bold ${
											lastBuildStatus === "success"
												? "text-green-500"
												: lastBuildStatus === "failed"
													? "text-red-500"
													: "text-yellow-500"
										}`}
									>
										{getStatusDisplay(lastBuildStatus).label}
									</span>
								</div>
								<p className="text-sm text-muted-foreground pl-11">
									{lastBuildTime}
								</p>
							</>
						) : (
							<p className="text-muted-foreground text-sm">No builds yet</p>
						)}
					</CardContent>
				</Card>

				{/* Row 2 - Quick Actions and Recent Deployments */}
				<Card>
					<CardHeader>
						<div>
							<CardTitle className="text-lg">Quick Actions</CardTitle>
							<CardDescription>Get started with Ploy</CardDescription>
						</div>
					</CardHeader>
					<CardContent className="space-y-3">
						{quickActions.map((action, index) => {
							const ActionIcon = action.icon;
							const content = (
								<GlassContainer
									rounded="lg"
									shadow="sm"
									className="group cursor-pointer hover:dark:bg-white/[0.05] hover:bg-black/[0.02] transition-colors"
								>
									<div className="flex items-center gap-3 px-4 py-3">
										<ActionIcon className="w-4 h-4 text-muted-foreground group-hover:text-foreground transition-colors" />
										<span className="text-sm text-muted-foreground group-hover:text-foreground transition-colors">
											{action.label}
										</span>
									</div>
								</GlassContainer>
							);

							if (action.onClick) {
								return (
									<button
										key={index}
										onClick={action.onClick}
										className="w-full text-left"
									>
										{content}
									</button>
								);
							}

							if (action.external) {
								return (
									<a
										key={index}
										href={action.href}
										target="_blank"
										rel="noopener noreferrer"
										className="block"
									>
										{content}
									</a>
								);
							}

							return (
								<Link key={index} href={action.href || "#"} className="block">
									{content}
								</Link>
							);
						})}
					</CardContent>
				</Card>

				<Card className="lg:col-span-2">
					<CardHeader>
						<div>
							<CardTitle className="text-lg">Recent Deployments</CardTitle>
							<CardDescription>
								Latest builds from your connected repository
							</CardDescription>
						</div>
					</CardHeader>
					<CardContent>
						{deployments.length === 0 ? (
							<div className="flex items-center justify-center h-32 text-muted-foreground">
								No deployments yet
							</div>
						) : (
							<div className="space-y-4">
								{deployments.map((deployment) => {
									const statusDisplay = getStatusDisplay(deployment.status);
									const isCurrent =
										deployment.id === project?.latestDeploymentId;

									return (
										<Link
											key={deployment.id}
											href={`/dashboard/${orgId}/${projectId}/deployments/${deployment.id}`}
											className="block"
										>
											<GlassContainer
												rounded="xl"
												shadow="sm"
												className="p-4 hover:dark:bg-white/[0.03] hover:bg-black/[0.01] transition-colors"
											>
												<div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
													<div className="space-y-2 flex-1 min-w-0">
														<div className="flex flex-wrap items-center gap-2">
															<Tag
																icon={
																	deployment.status === "success" ? (
																		<Check />
																	) : deployment.status === "failed" ? (
																		<X />
																	) : undefined
																}
																variant={
																	deployment.status === "success"
																		? "success"
																		: deployment.status === "failed"
																			? "error"
																			: "default"
																}
															>
																{statusDisplay.label}
															</Tag>

															{isCurrent && (
																<Tag variant="success">Production</Tag>
															)}

															<span className="text-sm text-muted-foreground font-mono">
																{deployment.branch}
															</span>

															<span className="text-sm text-muted-foreground font-mono">
																{deployment.commitSha.substring(0, 7)}
															</span>

															{deployment.prNumber && (
																<Tag variant="purple">
																	PR #{deployment.prNumber}
																</Tag>
															)}
														</div>

														{deployment.commitMessage && (
															<p
																className="text-sm text-muted-foreground line-clamp-1"
																title={deployment.commitMessage}
															>
																{deployment.commitMessage}
															</p>
														)}
													</div>

													<div className="text-xs text-muted-foreground whitespace-nowrap pt-1">
														{formatDistanceToNow(
															new Date(deployment.createdAt),
															{ addSuffix: true },
														)}
													</div>
												</div>
											</GlassContainer>
										</Link>
									);
								})}
							</div>
						)}
					</CardContent>
				</Card>

				{/* Row 3 - Analytics */}
				<Card className="lg:col-span-3">
					<CardHeader>
						<div>
							<div className="flex items-center gap-2 mb-1">
								<BarChart3 className="w-5 h-5 text-muted-foreground" />
								<CardTitle className="text-lg">Analytics Overview</CardTitle>
							</div>
							<CardDescription>Last 24 hours</CardDescription>
						</div>
					</CardHeader>
					<CardContent>
						{analyticsLoading ? (
							<div className="flex items-center justify-center h-32 text-muted-foreground">
								Loading...
							</div>
						) : (
							<div className="space-y-8">
								<div className="grid grid-cols-3 gap-4">
									{[
										{
											icon: Activity,
											label: "Requests",
											value:
												analyticsSummary?.totalRequests?.toLocaleString() ||
												"0",
										},
										{
											icon: Users,
											label: "Visitors",
											value:
												analyticsSummary?.uniqueVisitors?.toLocaleString() ||
												"0",
										},
										{
											icon: Eye,
											label: "Pageviews",
											value:
												analyticsSummary?.pageviews?.toLocaleString() || "0",
										},
									].map((metric, index) => {
										const MetricIcon = metric.icon;
										return (
											<div
												key={index}
												className="flex flex-col items-center justify-center text-center"
											>
												<MetricIcon className="w-5 h-5 mb-3 text-muted-foreground" />
												<div className="text-3xl font-bold dark:text-white text-gray-900 mb-1">
													{metric.value}
												</div>
												<div className="text-xs text-muted-foreground uppercase tracking-wider">
													{metric.label}
												</div>
											</div>
										);
									})}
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
	);
}
