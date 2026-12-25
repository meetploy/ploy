"use client";

import {
	Github,
	Settings,
	ExternalLink,
	AlertTriangle,
	Activity,
	BarChart3,
	Plus,
	Layers,
	Check,
	X,
	HardDrive,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { CreateDeploymentDialog } from "@/components/dashboard/create-deployment-dialog";
import {
	CurrentDeploymentCard,
	getDeploymentStatusStyle,
	LastBuildCard,
} from "@/components/dashboard/deployment-status-cards";
import { PreviewNotice } from "@/components/dashboard/preview-notice";
import { GitHubConnectionAlerts } from "@/components/github/github-connection-alerts";
import { PushToDeployEmptyState } from "@/components/repository/push-to-deploy-empty-state";
import { formatBytes } from "@/lib/analytics-format";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { getStatusDisplay, isDeploymentInProgress } from "@/lib/status-utils";

import { getRepositoryWebUrl, isPloyRepository } from "@meetploy/shared";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	GlassContainer,
	Tag,
	Time,
} from "@meetploy/storybook";

import type { PreviewNotice as Notice } from "@/lib/preview-notice";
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
	previewNotice: Notice | null;
}

export function DashboardContent({
	orgId,
	projectId,
	project,
	repository: initialRepository,
	hasInstallation: initialHasInstallation,
	deployments: initialDeployments,
	previewNotice,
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
					repositoryId: repositoryId ?? "",
				},
			},
		},
		{
			enabled: !!repositoryId,
		},
	);

	const repository = repositoryData?.repository ?? initialRepository;
	const isPloyRepo = isPloyRepository(repository);
	const repositoryWebUrl = getRepositoryWebUrl(repository);

	const { data: deploymentsData, refetch: refetchDeployments } = api.useQuery(
		"get",
		"/deployments",
		{
			params: {
				query: {
					projectId: projectId ?? "",
					limit: "3",
				},
			},
		},
		{
			enabled: !!projectId,
			refetchInterval: (query) =>
				query.state.data?.deployments.some((deployment) =>
					isDeploymentInProgress(deployment.status),
				)
					? 5000
					: false,
		},
	);

	const { data: customDomainsData } = api.useQuery(
		"get",
		"/custom-domains/{projectId}",
		{
			params: {
				path: {
					projectId: projectId ?? "",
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
	const latestDeploymentId = project?.latestDeploymentId ?? null;
	const listedProductionDeployment = latestDeploymentId
		? deployments.find((d) => d.id === latestDeploymentId)
		: undefined;

	const { data: productionDeploymentData } = api.useQuery(
		"get",
		"/deployments/{deploymentId}",
		{
			params: {
				path: {
					deploymentId: latestDeploymentId ?? "",
				},
			},
		},
		{
			enabled: !!latestDeploymentId && !listedProductionDeployment,
		},
	);

	const currentDeployment =
		listedProductionDeployment ??
		productionDeploymentData?.deployment ??
		lastDeployment;

	const isProduction =
		!!currentDeployment && currentDeployment.id === latestDeploymentId;

	const quickActions = [
		{
			icon: Plus,
			label: "Create Deployment",
			onClick: () => {
				setIsCreateDeploymentOpen(true);
			},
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
		...(repositoryWebUrl
			? [
					{
						icon: Github,
						label: "View Repository",
						href: repositoryWebUrl,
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
					void refetchDeployments();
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
						onClick={() => {
							setIsCreateDeploymentOpen(true);
						}}
					>
						<Plus className="h-4 w-4 mr-2" />
						Create Deployment
					</Button>
					{fullDeploymentUrl && (
						<Button
							render={
								<a
									href={fullDeploymentUrl}
									target="_blank"
									rel="noopener noreferrer"
								/>
							}
						>
							<ExternalLink className="mr-2 h-4 w-4" />
							Visit Site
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
							This project is not connected to a repository. Connect a
							repository to enable syncing.
						</AlertDescription>
					</Alert>
				)}

				<GitHubConnectionAlerts
					repositoryId={repositoryId}
					repositoryStatus={repository?.status}
					repositoryProvider={repository?.provider}
					initialHasInstallation={initialHasInstallation}
				/>

				<PreviewNotice
					key={projectId}
					orgId={orgId}
					projectId={projectId}
					initialNotice={previewNotice}
				/>
			</div>

			{/* Dashboard Grid */}
			<div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
				{/* Row 1 - Status Cards */}
				<Card className="h-48 flex flex-col">
					<CardHeader>
						<CardTitle>Live URLs</CardTitle>
						<Button
							variant="ghost"
							size="icon"
							render={
								<a
									href={fullDeploymentUrl ?? "#"}
									target="_blank"
									rel="noopener noreferrer"
								/>
							}
						>
							<ExternalLink className="h-4 w-4" />
						</Button>
					</CardHeader>
					<CardContent className="flex-1 flex items-center min-w-0">
						{fullDeploymentUrl || verifiedCustomDomain ? (
							<div className="space-y-2 min-w-0 w-full">
								{fullDeploymentUrl && (
									<a
										href={fullDeploymentUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="text-blue-500 hover:text-blue-400 transition-colors text-sm truncate block"
									>
										{fullDeploymentUrl}
									</a>
								)}
								{verifiedCustomDomain && (
									<a
										href={`${protocol}://${verifiedCustomDomain.domain}`}
										target="_blank"
										rel="noopener noreferrer"
										className="text-blue-500 hover:text-blue-400 transition-colors text-sm truncate block"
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

				<CurrentDeploymentCard
					orgId={orgId}
					projectId={projectId}
					deployment={currentDeployment}
					isProduction={isProduction}
					repository={repository}
					branchUrl={
						currentDeployment && deploymentUrl
							? `${protocol}://${deploymentUrl}---${currentDeployment.sanitizedBranch}.${config.customDomain}`
							: null
					}
					commitPreviewUrl={
						currentDeployment && deploymentUrl
							? `${protocol}://${deploymentUrl}--${currentDeployment.commitSha.substring(0, 7)}.${config.customDomain}`
							: null
					}
				/>

				<LastBuildCard
					orgId={orgId}
					projectId={projectId}
					deployment={lastDeployment}
				/>

				{/* Row 2 - Quick Actions and Recent Deployments */}
				<Card>
					<CardHeader>
						<div>
							<CardTitle className="text-lg">Quick Actions</CardTitle>
							<CardDescription>Get started with Ploy</CardDescription>
						</div>
					</CardHeader>
					<CardContent className="space-y-3">
						{quickActions.map((action) => {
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
										key={action.label}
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
										key={action.label}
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
								<Link
									prefetch={true}
									key={action.label}
									href={action.href ?? "#"}
									className="block"
								>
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
						{deployments.length === 0 && isPloyRepo && repository ? (
							<PushToDeployEmptyState
								repositoryId={repository.id}
								defaultBranch={repository.defaultBranch}
								projectId={projectId}
							/>
						) : deployments.length === 0 ? (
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
											prefetch={true}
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
																	) : deployment.status === "failure" ? (
																		<X />
																	) : undefined
																}
																variant={
																	getDeploymentStatusStyle(deployment.status)
																		.tag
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

													<Time
														timestamp={deployment.createdAt}
														className="text-xs text-muted-foreground whitespace-nowrap pt-1"
													/>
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
								<CardTitle className="text-lg">Traffic Overview</CardTitle>
							</div>
							<CardDescription>
								Last 24 hours · All requests, including assets, APIs and bots
							</CardDescription>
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
												analyticsSummary?.totalRequests?.toLocaleString() ??
												"0",
										},
										{
											icon: AlertTriangle,
											label: "Errors",
											value: analyticsSummary?.errors?.toLocaleString() ?? "0",
										},
										{
											icon: HardDrive,
											label: "Bandwidth",
											value: formatBytes(
												Number(analyticsSummary?.totalBandwidth ?? 0),
											),
										},
									].map((metric) => {
										const MetricIcon = metric.icon;
										return (
											<div
												key={metric.label}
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

								<div className="grid gap-2 sm:grid-cols-2">
									<Button
										variant="outline"
										className="w-full"
										render={
											<Link
												prefetch={true}
												href={`/dashboard/${orgId}/${projectId}/analytics`}
											/>
										}
									>
										<BarChart3 className="mr-2 h-4 w-4" />
										View Traffic
									</Button>
									<Button
										variant="outline"
										className="w-full"
										render={
											<Link
												prefetch={true}
												href={`/dashboard/${orgId}/${projectId}/analytics?view=web`}
											/>
										}
									>
										<BarChart3 className="mr-2 h-4 w-4" />
										View Web analytics
									</Button>
								</div>
							</div>
						)}
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
