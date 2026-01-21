"use client";

import { formatDistanceToNow } from "date-fns";
import {
	Eye,
	ExternalLink,
	GitBranch,
	GitCommit,
	Plus,
	RotateCw,
	Undo2,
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
import { getStatusDisplay } from "@/lib/status-utils";
import { formatLogDateTime } from "@/lib/utils";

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
					<div className="bg-card border rounded-lg p-6 max-w-md mx-4">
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
					</div>
				</div>
			)}
			<div className="flex items-center justify-between">
				<h1 className="text-2xl font-bold">Deployments</h1>
				<div className="flex items-center gap-3">
					{branches.length > 0 && (
						<div className="flex items-center gap-2">
							<label
								htmlFor="branch-filter"
								className="text-sm text-muted-foreground"
							>
								Branch:
							</label>
							<select
								id="branch-filter"
								value={selectedBranch}
								onChange={(e) => setSelectedBranch(e.target.value)}
								className="rounded-md border border-input bg-background px-3 py-2 text-sm"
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
				<div className="rounded-lg border bg-card p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-muted-foreground" />
					<h3 className="mt-4 text-lg font-medium">No deployments yet</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						Deploy your documentation by pushing to your connected repository.
					</p>
				</div>
			) : (
				<div className="space-y-4 min-w-0">
					{data.deployments.map((deployment) => {
						const statusDisplay = getStatusDisplay(deployment.status);
						const isRetrying = retryingDeployments.has(deployment.id);
						const isRollingBack = rollingBackDeployments.has(deployment.id);
						const canRetry =
							deployment.status === "failure" ||
							deployment.status === "success" ||
							deployment.status === "timeout";
						const canRollback = deployment.status === "success";
						const isCurrent = deployment.id === latestDeploymentId;

						return (
							<div
								key={deployment.id}
								className={`rounded-lg border p-6 min-w-0 overflow-hidden ${isCurrent ? "bg-green-50/50 dark:bg-green-950/20 border-green-500/30" : "bg-card"}`}
							>
								<div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4 min-w-0 overflow-hidden">
									<div className="flex-1 flex flex-col min-w-0 overflow-hidden">
										<div className="flex items-center gap-3 flex-wrap min-w-0">
											<span
												className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold flex-shrink-0 ${statusDisplay.color}`}
											>
												<span>{statusDisplay.icon}</span>
												{statusDisplay.label}
											</span>
											{isCurrent && (
												<span className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 flex-shrink-0">
													Production
												</span>
											)}
											<div className="inline-flex items-center gap-1 flex-shrink-0">
												<span className="text-sm font-mono text-muted-foreground">
													{deployment.commitSha.substring(0, 7)}
												</span>
												{deploymentUrl && (
													<a
														href={`${protocol}://${deploymentUrl}--${deployment.commitSha.substring(0, 7)}.${config.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-muted-foreground hover:text-blue-600 transition-colors"
														title="View SHA preview deployment"
														onClick={(e) => e.stopPropagation()}
													>
														<ExternalLink className="h-3 w-3" />
													</a>
												)}
											</div>
											<div className="inline-flex items-center gap-1 text-sm text-muted-foreground min-w-0">
												<GitBranch className="h-3 w-3 flex-shrink-0" />
												<span className="truncate">{deployment.branch}</span>
												{deploymentUrl && (
													<a
														href={`${protocol}://${deploymentUrl}---${deployment.sanitizedBranch}.${config.customDomain}`}
														target="_blank"
														rel="noopener noreferrer"
														className="text-muted-foreground hover:text-blue-600 transition-colors flex-shrink-0"
														title="View branch deployment"
														onClick={(e) => e.stopPropagation()}
													>
														<ExternalLink className="h-3 w-3" />
													</a>
												)}
											</div>
											{deployment.prNumber && deployment.repository && (
												<a
													href={`https://github.com/${deployment.repository.fullName}/pull/${deployment.prNumber}`}
													target="_blank"
													rel="noopener noreferrer"
													className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200 hover:bg-purple-200 dark:hover:bg-purple-800 transition-colors flex-shrink-0"
													onClick={(e) => e.stopPropagation()}
												>
													PR #{deployment.prNumber}
												</a>
											)}
										</div>
										{deployment.commitMessage && (
											<p
												className="mt-2 text-sm text-muted-foreground truncate w-full"
												title={deployment.commitMessage}
											>
												{deployment.commitMessage}
											</p>
										)}
										{deployment.errorMessage && (
											<pre className="mt-2 text-sm text-red-600 dark:text-red-400 font-mono whitespace-pre overflow-auto max-h-48">
												{deployment.errorMessage}
											</pre>
										)}
									</div>
									<div className="flex flex-col md:items-end gap-2 flex-shrink-0">
										<TooltipProvider>
											<Tooltip>
												<TooltipTrigger asChild>
													<span className="text-xs text-muted-foreground cursor-default">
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
										<div className="flex flex-col md:flex-row items-stretch md:items-center gap-2 w-full md:w-auto">
											<Button
												variant="outline"
												size="sm"
												className="h-7 text-xs justify-start md:justify-center"
												asChild
											>
												<Link
													href={`/dashboard/${orgId}/${projectId}/deployments/${deployment.id}`}
												>
													<Eye className="h-3 w-3 mr-1" />
													View Details
												</Link>
											</Button>
											{canRollback && (
												<Button
													variant="outline"
													size="sm"
													disabled={isRollingBack}
													onClick={(e) => {
														e.preventDefault();
														e.stopPropagation();
														setRollbackConfirmId(deployment.id);
													}}
													className="h-7 text-xs justify-start md:justify-center"
												>
													<Undo2
														className={`h-3 w-3 mr-1 ${isRollingBack ? "animate-spin" : ""}`}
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
													className="h-7 text-xs justify-start md:justify-center"
												>
													<RotateCw
														className={`h-3 w-3 mr-1 ${isRetrying ? "animate-spin" : ""}`}
													/>
													Retry
												</Button>
											)}
										</div>
									</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
