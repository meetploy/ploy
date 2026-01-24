"use client";

import { formatDistanceToNow } from "date-fns";
import {
	CheckCircle2,
	ChevronDown,
	Clock,
	Eye,
	ExternalLink,
	GitBranch,
	GitCommit,
	Globe,
	Loader2,
	Plus,
	RotateCw,
	Undo2,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useMemo, useState } from "react";

import { CreateDeploymentDialog } from "@/components/dashboard/create-deployment-dialog";
import { Button } from "@/lib/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/lib/components/tooltip";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";
import { formatLogDateTime } from "@/lib/utils";

import { GlassContainer } from "@meetploy/storybook";

type StatusType =
	| "pending"
	| "syncing"
	| "building"
	| "uploading"
	| "success"
	| "failure"
	| "timeout";

const statusConfig: Record<
	StatusType,
	{
		icon: React.ComponentType<{ className?: string }>;
		label: string;
		colors: string;
	}
> = {
	pending: {
		icon: Loader2,
		label: "Pending",
		colors:
			"dark:bg-gray-500/10 bg-gray-50 dark:text-gray-400 text-gray-600 border-gray-200 dark:border-gray-500/20",
	},
	syncing: {
		icon: Loader2,
		label: "Syncing",
		colors:
			"dark:bg-blue-500/10 bg-blue-50 dark:text-blue-400 text-blue-600 border-blue-200 dark:border-blue-500/20",
	},
	building: {
		icon: Loader2,
		label: "Building",
		colors:
			"dark:bg-blue-500/10 bg-blue-50 dark:text-blue-400 text-blue-600 border-blue-200 dark:border-blue-500/20",
	},
	uploading: {
		icon: Loader2,
		label: "Uploading",
		colors:
			"dark:bg-blue-500/10 bg-blue-50 dark:text-blue-400 text-blue-600 border-blue-200 dark:border-blue-500/20",
	},
	success: {
		icon: CheckCircle2,
		label: "Success",
		colors:
			"dark:bg-green-500/10 bg-green-50 dark:text-green-400 text-green-600 border-green-200 dark:border-green-500/20",
	},
	failure: {
		icon: XCircle,
		label: "Failed",
		colors:
			"dark:bg-red-500/10 bg-red-50 dark:text-red-400 text-red-600 border-red-200 dark:border-red-500/20",
	},
	timeout: {
		icon: Clock,
		label: "Timeout",
		colors:
			"dark:bg-orange-500/10 bg-orange-50 dark:text-orange-400 text-orange-600 border-orange-200 dark:border-orange-500/20",
	},
};

function StatusBadge({ status }: { status: StatusType }) {
	const config = statusConfig[status] || statusConfig.pending;
	const Icon = config.icon;
	const isAnimated = ["pending", "syncing", "building", "uploading"].includes(
		status,
	);

	return (
		<GlassContainer
			rounded="lg"
			shadow="sm"
			className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 ${config.colors}`}
		>
			<Icon
				className={`w-3 h-3 flex-shrink-0 ${isAnimated ? "animate-spin" : ""}`}
			/>
			<span className="text-xs font-medium leading-none">{config.label}</span>
		</GlassContainer>
	);
}

function ProductionBadge() {
	return (
		<GlassContainer
			rounded="lg"
			shadow="sm"
			className="inline-flex items-center gap-1.5 px-2.5 py-1.5 dark:bg-emerald-500/10 bg-emerald-50 dark:text-emerald-400 text-emerald-600 border-emerald-200 dark:border-emerald-500/20"
		>
			<Globe className="w-3 h-3 flex-shrink-0" />
			<span className="text-xs font-medium leading-none">Production</span>
		</GlassContainer>
	);
}

export default function DeploymentsPage() {
	const { selectedProject } = useDashboardContext();
	const api = useApi();
	const config = useAppConfig();
	const params = useParams();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const [retryingDeployments, setRetryingDeployments] = useState<Set<string>>(
		new Set(),
	);
	const [rollingBackDeployments, setRollingBackDeployments] = useState<
		Set<string>
	>(new Set());
	const [rollbackConfirmId, setRollbackConfirmId] = useState<string | null>(
		null,
	);
	const [selectedBranch, setSelectedBranch] = useState<string>("");
	const [isCreateDeploymentOpen, setIsCreateDeploymentOpen] = useState(false);

	const deploymentUrl = selectedProject?.deploymentUrl;
	const protocol =
		process.env.NEXT_PUBLIC_USE_LOCAL === "true" ? "http" : "https";

	// Fetch project to get latest latestDeploymentId
	const { data: projectData, refetch: refetchProject } = api.useQuery(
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

	const latestDeploymentId = projectData?.project.latestDeploymentId;

	// Fetch deployments with auto-refresh every 5s, filtered by projectId
	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/deployments",
		{
			params: {
				query: {
					projectId: projectId || "",
					...(selectedBranch && { branch: selectedBranch }),
					limit: "50",
				},
			},
		},
		{
			enabled: !!projectId,
			refetchOnMount: true,
			refetchInterval: 5000,
		},
	);

	// Extract unique branches from deployments
	const branches = useMemo(() => {
		if (!data?.deployments) {
			return [];
		}
		const branchSet = new Set(data.deployments.map((d) => d.branch));
		return Array.from(branchSet).sort();
	}, [data?.deployments]);

	const retryMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/retry",
	);

	const rollbackMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/rollback",
	);

	const handleRetry = async (deploymentId: string, e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();

		setRetryingDeployments((prev) => new Set(prev).add(deploymentId));

		try {
			await retryMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
			});

			// Refetch deployments to show the new retry
			await refetch();
		} catch (error) {
			console.error("Failed to retry deployment:", error);
		} finally {
			setRetryingDeployments((prev) => {
				const next = new Set(prev);
				next.delete(deploymentId);
				return next;
			});
		}
	};

	const handleRollback = async (deploymentId: string) => {
		setRollingBackDeployments((prev) => new Set(prev).add(deploymentId));
		setRollbackConfirmId(null);

		try {
			await rollbackMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
			});

			await Promise.all([refetch(), refetchProject()]);
		} catch (error) {
			console.error("Failed to rollback deployment:", error);
		} finally {
			setRollingBackDeployments((prev) => {
				const next = new Set(prev);
				next.delete(deploymentId);
				return next;
			});
		}
	};

	if (isLoading) {
		return (
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h1 className="text-2xl font-bold">Deployments</h1>
				</div>
				<div className="text-sm text-muted-foreground">Loading...</div>
			</div>
		);
	}

	if (!data) {
		return (
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h1 className="text-2xl font-bold">Deployments</h1>
				</div>
				<div className="text-sm text-red-600 dark:text-red-400">
					Failed to load deployments. Please try again later.
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-6 min-w-0 overflow-hidden">
			<CreateDeploymentDialog
				isOpen={isCreateDeploymentOpen}
				setIsOpen={setIsCreateDeploymentOpen}
				projectId={projectId}
				onDeploymentCreated={() => {
					refetch();
					refetchProject();
				}}
			/>
			{rollbackConfirmId && (
				<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
					<GlassContainer
						rounded="xl"
						shadow="lg"
						className="p-6 max-w-md mx-4"
					>
						<h2 className="text-lg font-bold mb-2">Confirm Rollback</h2>
						<p className="text-sm text-muted-foreground mb-4">
							Are you sure you want to rollback production to this deployment?
							This will make this deployment the active production deployment.
						</p>
						<div className="flex gap-3 justify-end">
							<Button
								variant="outline"
								size="sm"
								onClick={() => setRollbackConfirmId(null)}
								disabled={rollingBackDeployments.has(rollbackConfirmId)}
							>
								Cancel
							</Button>
							<Button
								variant="destructive"
								size="sm"
								onClick={() => handleRollback(rollbackConfirmId)}
								disabled={rollingBackDeployments.has(rollbackConfirmId)}
							>
								<Undo2
									className={`mr-2 h-4 w-4 ${rollingBackDeployments.has(rollbackConfirmId) ? "animate-spin" : ""}`}
								/>
								{rollingBackDeployments.has(rollbackConfirmId)
									? "Rolling back..."
									: "Rollback"}
							</Button>
						</div>
					</GlassContainer>
				</div>
			)}

			{/* Page Header */}
			<div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
				<h1 className="text-2xl font-bold tracking-tight">Deployments</h1>

				<div className="flex items-center gap-3">
					{branches.length > 0 && (
						<div className="flex items-center gap-2 text-sm text-muted-foreground">
							<span>Branch:</span>
							<button
								className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-border hover:border-gray-300 dark:hover:border-white/[0.15] transition-colors bg-background"
								onClick={(e) => {
									const select = e.currentTarget
										.nextElementSibling as HTMLSelectElement;
									select?.click();
								}}
							>
								<span className="text-foreground font-medium">
									{selectedBranch || "All branches"}
								</span>
								<ChevronDown className="w-4 h-4" />
							</button>
							<select
								value={selectedBranch}
								onChange={(e) => setSelectedBranch(e.target.value)}
								className="sr-only"
							>
								<option value="">All branches</option>
								{branches.map((branch) => (
									<option key={branch} value={branch}>
										{branch}
									</option>
								))}
							</select>
						</div>
					)}
					<Button size="sm" onClick={() => setIsCreateDeploymentOpen(true)}>
						<Plus className="h-4 w-4 mr-1" />
						Create Deployment
					</Button>
				</div>
			</div>

			{!data.deployments || data.deployments.length === 0 ? (
				<GlassContainer rounded="2xl" shadow="lg" className="p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-muted-foreground" />
					<h3 className="mt-4 text-lg font-medium">No deployments yet</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						Deploy your documentation by pushing to your connected repository.
					</p>
				</GlassContainer>
			) : (
				<div className="space-y-4 min-w-0">
					{data.deployments.map((deployment) => {
						const isRetrying = retryingDeployments.has(deployment.id);
						const isRollingBack = rollingBackDeployments.has(deployment.id);
						const canRetry =
							deployment.status === "failure" ||
							deployment.status === "success" ||
							deployment.status === "timeout";
						const canRollback = deployment.status === "success";
						const isCurrent = deployment.id === latestDeploymentId;

						return (
							<GlassContainer
								key={deployment.id}
								rounded="2xl"
								shadow="lg"
								className={`p-5 hover:border-gray-300 dark:hover:border-white/[0.15] transition-colors ${isCurrent ? "!border-emerald-500/30 dark:!border-emerald-500/30" : ""}`}
							>
								<div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
									{/* Left Content */}
									<div className="flex-1 min-w-0 space-y-3">
										{/* Header Row: Badges & Metadata */}
										<div className="flex flex-wrap items-center gap-3">
											<StatusBadge status={deployment.status as StatusType} />
											{isCurrent && <ProductionBadge />}

											<div className="flex items-center gap-3 text-sm text-muted-foreground ml-1">
												<span className="flex items-center gap-1">
													<span className="font-mono">
														{deployment.commitSha.substring(0, 7)}
													</span>
													{deploymentUrl && (
														<a
															href={`${protocol}://${deploymentUrl}--${deployment.commitSha.substring(0, 7)}.${config.customDomain}`}
															target="_blank"
															rel="noopener noreferrer"
															className="hover:text-foreground transition-colors"
															title="View SHA preview deployment"
															onClick={(e) => e.stopPropagation()}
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
													{deploymentUrl && (
														<a
															href={`${protocol}://${deploymentUrl}---${deployment.sanitizedBranch}.${config.customDomain}`}
															target="_blank"
															rel="noopener noreferrer"
															className="hover:text-foreground transition-colors"
															title="View branch deployment"
															onClick={(e) => e.stopPropagation()}
														>
															<ExternalLink className="w-3 h-3" />
														</a>
													)}
												</span>
											</div>

											{deployment.prNumber && deployment.repository && (
												<a
													href={`https://github.com/${deployment.repository.fullName}/pull/${deployment.prNumber}`}
													target="_blank"
													rel="noopener noreferrer"
													className="inline-flex"
													onClick={(e) => e.stopPropagation()}
												>
													<GlassContainer
														rounded="lg"
														shadow="sm"
														className="inline-flex items-center gap-1.5 px-2.5 py-1.5 dark:bg-purple-500/10 bg-purple-50 dark:text-purple-400 text-purple-600 border-purple-200 dark:border-purple-500/20 hover:dark:bg-purple-500/20 hover:bg-purple-100 transition-colors"
													>
														<span className="text-xs font-medium leading-none">
															PR #{deployment.prNumber}
														</span>
													</GlassContainer>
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
											</div>
										)}
									</div>

									{/* Right Content: Actions & Time */}
									<div className="flex flex-row md:flex-col items-center md:items-end justify-between md:justify-start gap-4 md:gap-2 shrink-0">
										<TooltipProvider>
											<Tooltip>
												<TooltipTrigger asChild>
													<span className="text-xs text-muted-foreground whitespace-nowrap order-2 md:order-1 cursor-default">
														{formatDistanceToNow(
															new Date(deployment.createdAt),
															{ addSuffix: true },
														)}
													</span>
												</TooltipTrigger>
												<TooltipContent>
													{formatLogDateTime(deployment.createdAt)}
												</TooltipContent>
											</Tooltip>
										</TooltipProvider>

										<div className="flex items-center gap-2 order-1 md:order-2">
											<Button
												variant="outline"
												size="sm"
												className="h-8 text-xs"
												asChild
											>
												<Link
													href={`/dashboard/${orgId}/${projectId}/deployments/${deployment.id}`}
												>
													<Eye className="h-3 w-3 mr-1.5" />
													View Details
												</Link>
											</Button>
											{canRollback && !isCurrent && (
												<Button
													variant="outline"
													size="sm"
													disabled={isRollingBack}
													onClick={(e) => {
														e.preventDefault();
														e.stopPropagation();
														setRollbackConfirmId(deployment.id);
													}}
													className="h-8 text-xs"
												>
													<Undo2
														className={`h-3 w-3 mr-1.5 ${isRollingBack ? "animate-spin" : ""}`}
													/>
													Rollback
												</Button>
											)}
											{canRetry && (
												<Button
													variant="outline"
													size="sm"
													disabled={isRetrying}
													onClick={(e) => handleRetry(deployment.id, e)}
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
					})}
				</div>
			)}
		</div>
	);
}
