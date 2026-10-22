"use client";

import {
	Ban,
	ChevronDown,
	GitCommit,
	Plus,
	RotateCw,
	Undo2,
} from "lucide-react";
import { useParams } from "next/navigation";
import { useMemo, useState } from "react";

import { CreateDeploymentDialog } from "@/components/dashboard/create-deployment-dialog";
import { DeploymentCard } from "@/components/deployment";
import { GitHubConnectionAlerts } from "@/components/github/github-connection-alerts";
import { useAnalytics } from "@/lib/analytics";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";
import { isDeploymentInProgress } from "@/lib/status-utils";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Button,
	GlassContainer,
} from "@meetploy/storybook";

export default function DeploymentsPage() {
	const { selectedProject } = useDashboardContext();
	const api = useApi();
	const { capture } = useAnalytics();
	const params = useParams();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const [retryingDeployments, setRetryingDeployments] = useState<Set<string>>(
		new Set(),
	);
	const [rollingBackDeployments, setRollingBackDeployments] = useState<
		Set<string>
	>(new Set());
	const [cancellingDeployments, setCancellingDeployments] = useState<
		Set<string>
	>(new Set());
	const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null);
	const [rollbackConfirmId, setRollbackConfirmId] = useState<string | null>(
		null,
	);
	const [retryConfirmId, setRetryConfirmId] = useState<string | null>(null);
	const [retryClearCache, setRetryClearCache] = useState(false);
	const [selectedBranch, setSelectedBranch] = useState<string>("");
	const [isCreateDeploymentOpen, setIsCreateDeploymentOpen] = useState(false);

	const deploymentUrl = selectedProject?.deploymentUrl;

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
					projectId: projectId ?? "",
					...(selectedBranch && { branch: selectedBranch }),
					limit: "50",
				},
			},
		},
		{
			enabled: !!projectId,
			refetchOnMount: true,
			refetchInterval: (query) =>
				query.state.data?.deployments.some((deployment) =>
					isDeploymentInProgress(deployment.status),
				)
					? 5000
					: false,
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

	const cancelMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/cancel",
	);

	const handleRetryClick = (deploymentId: string, e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		setRetryClearCache(false);
		setRetryConfirmId(deploymentId);
	};

	const handleRetryConfirm = async () => {
		if (!retryConfirmId) {
			return;
		}
		const deploymentId = retryConfirmId;
		const clearCache = retryClearCache;
		setRetryConfirmId(null);

		setRetryingDeployments((prev) => new Set(prev).add(deploymentId));

		try {
			await retryMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
				body: {
					clearCache,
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

	const handleCancel = async () => {
		if (!cancelConfirmId) {
			return;
		}
		const deploymentId = cancelConfirmId;
		setCancelConfirmId(null);

		setCancellingDeployments((prev) => new Set(prev).add(deploymentId));

		try {
			await cancelMutation.mutateAsync({
				params: {
					path: {
						deploymentId,
					},
				},
			});

			capture("deployment_cancelled", {
				project_id: projectId,
				deployment_id: deploymentId,
			});

			await refetch();
		} catch (error) {
			console.error("Failed to cancel deployment:", error);
		} finally {
			setCancellingDeployments((prev) => {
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
					void refetch();
					void refetchProject();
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
								onClick={() => {
									setRollbackConfirmId(null);
								}}
								disabled={rollingBackDeployments.has(rollbackConfirmId)}
							>
								Cancel
							</Button>
							<Button
								variant="destructive"
								size="sm"
								onClick={() => void handleRollback(rollbackConfirmId)}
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

			<AlertDialog
				open={!!retryConfirmId}
				onOpenChange={(open) => {
					if (!open) {
						setRetryConfirmId(null);
					}
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Confirm Retry</AlertDialogTitle>
						<AlertDialogDescription>
							Are you sure you want to retry this deployment?
						</AlertDialogDescription>
					</AlertDialogHeader>
					<label className="flex items-center gap-2 cursor-pointer select-none text-sm">
						<input
							type="checkbox"
							checked={retryClearCache}
							onChange={(e) => {
								setRetryClearCache(e.target.checked);
							}}
							className="h-4 w-4 rounded border-border accent-foreground cursor-pointer"
						/>
						<span>
							Clear build cache{" "}
							<span className="text-muted-foreground">
								(delete cached node_modules &amp; build artifacts)
							</span>
						</span>
					</label>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={() => void handleRetryConfirm()}>
							<RotateCw className="mr-2 h-4 w-4" />
							Retry
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			<AlertDialog
				open={!!cancelConfirmId}
				onOpenChange={(open) => {
					if (!open) {
						setCancelConfirmId(null);
					}
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Cancel Deployment</AlertDialogTitle>
						<AlertDialogDescription>
							Are you sure you want to cancel this deployment? The build will be
							stopped and the deployment marked as canceled.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep building</AlertDialogCancel>
						<AlertDialogAction onClick={() => void handleCancel()}>
							<Ban className="mr-2 h-4 w-4" />
							Cancel deployment
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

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
								onChange={(e) => {
									setSelectedBranch(e.target.value);
								}}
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
					<Button
						size="sm"
						onClick={() => {
							setIsCreateDeploymentOpen(true);
						}}
					>
						<Plus className="h-4 w-4 mr-1" />
						Create Deployment
					</Button>
				</div>
			</div>

			<GitHubConnectionAlerts
				repositoryId={projectData?.project.repositoryId}
			/>

			{!data.deployments || data.deployments.length === 0 ? (
				<GlassContainer rounded="2xl" shadow="lg" className="p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-muted-foreground" />
					<h3 className="mt-4 text-lg font-medium">No deployments yet</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						Deploy your project by pushing to your connected repository.
					</p>
				</GlassContainer>
			) : (
				<div className="space-y-4 min-w-0">
					{data.deployments.map((deployment) => {
						const canRetry =
							deployment.status === "failure" ||
							deployment.status === "success" ||
							deployment.status === "timeout";
						const canRollback = deployment.status === "success";
						const canCancel =
							deployment.status === "pending" ||
							deployment.status === "syncing" ||
							deployment.status === "building" ||
							deployment.status === "uploading";
						const isCurrent = deployment.id === latestDeploymentId;

						return (
							<DeploymentCard
								key={deployment.id}
								deployment={deployment}
								orgId={orgId}
								deploymentUrl={deploymentUrl}
								isRetrying={retryingDeployments.has(deployment.id)}
								isRollingBack={rollingBackDeployments.has(deployment.id)}
								isCancelling={cancellingDeployments.has(deployment.id)}
								isCurrent={isCurrent}
								canRetry={canRetry}
								canRollback={canRollback && !isCurrent}
								canCancel={canCancel}
								onRetry={handleRetryClick}
								onRollback={(id) => {
									setRollbackConfirmId(id);
								}}
								onCancel={(id) => {
									setCancelConfirmId(id);
								}}
							/>
						);
					})}
				</div>
			)}
		</div>
	);
}
