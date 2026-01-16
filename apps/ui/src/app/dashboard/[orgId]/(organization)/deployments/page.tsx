"use client";

import { formatDistanceToNow } from "date-fns";
import {
	AlertCircle,
	CheckCircle2,
	Eye,
	ExternalLink,
	FolderGit2,
	GitBranch,
	GitCommit,
	Loader2,
	RotateCw,
} from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/lib/components/tooltip";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { getStatusDisplay } from "@/lib/status-utils";
import { formatLogDateTime } from "@/lib/utils";

export default function OrgDeploymentsPage() {
	const api = useApi();
	const config = useAppConfig();
	const params = useParams();
	const searchParams = useSearchParams();

	const orgId = params.orgId as string;
	const commitSha = searchParams.get("commitSha") || "";
	const branch = searchParams.get("branch") || "";
	const projectIds = searchParams.get("projectIds") || "";

	const [retryingDeployments, setRetryingDeployments] = useState<Set<string>>(
		new Set(),
	);

	const protocol =
		process.env.NEXT_PUBLIC_USE_LOCAL === "true" ? "http" : "https";

	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/deployments/by-commit",
		{
			params: {
				query: {
					commitSha,
					branch,
					...(projectIds && { projectIds }),
				},
			},
		},
		{
			enabled: !!commitSha && !!branch,
			refetchOnMount: true,
			refetchInterval: 5000,
		},
	);

	const retryMutation = api.useMutation(
		"post",
		"/deployments/{deploymentId}/retry",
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

	// Calculate aggregate status
	const getAggregateStatus = () => {
		if (!data?.deployments || data.deployments.length === 0) {
			return null;
		}

		const allSuccess = data.deployments.every((d) => d.status === "success");
		const anyFailure = data.deployments.some((d) => d.status === "failure");
		const allCompleted = data.deployments.every(
			(d) => d.status === "success" || d.status === "failure",
		);

		if (allSuccess) {
			return {
				icon: <CheckCircle2 className="h-5 w-5 text-green-500" />,
				message: `All ${data.deployments.length} projects deployed successfully`,
				color: "text-green-600 dark:text-green-400",
			};
		} else if (anyFailure && allCompleted) {
			const failedCount = data.deployments.filter(
				(d) => d.status === "failure",
			).length;
			return {
				icon: <AlertCircle className="h-5 w-5 text-red-500" />,
				message: `${failedCount} of ${data.deployments.length} deployments failed`,
				color: "text-red-600 dark:text-red-400",
			};
		} else {
			const completedCount = data.deployments.filter(
				(d) => d.status === "success" || d.status === "failure",
			).length;
			return {
				icon: <Loader2 className="h-5 w-5 text-blue-500 animate-spin" />,
				message: `Deploying ${data.deployments.length} project(s)... (${completedCount}/${data.deployments.length} complete)`,
				color: "text-blue-600 dark:text-blue-400",
			};
		}
	};

	if (!commitSha || !branch) {
		return (
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h1 className="text-2xl font-bold">Deployments</h1>
				</div>
				<div className="rounded-lg border bg-card p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-muted-foreground" />
					<h3 className="mt-4 text-lg font-medium">No commit specified</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						This page shows deployments for a specific commit. Navigate here
						from a GitHub commit check to see deployment details.
					</p>
				</div>
			</div>
		);
	}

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

	const aggregateStatus = getAggregateStatus();

	return (
		<div className="space-y-6 min-w-0 overflow-hidden">
			<div className="flex flex-col gap-2">
				<h1 className="text-2xl font-bold">Commit Deployments</h1>
				<div className="flex items-center gap-4 text-sm text-muted-foreground">
					<div className="flex items-center gap-1">
						<GitCommit className="h-4 w-4" />
						<span className="font-mono">{commitSha.substring(0, 7)}</span>
					</div>
					<div className="flex items-center gap-1">
						<GitBranch className="h-4 w-4" />
						<span>{branch}</span>
					</div>
				</div>
			</div>

			{aggregateStatus && (
				<div className="rounded-lg border bg-card p-4">
					<div className="flex items-center gap-3">
						{aggregateStatus.icon}
						<span className={`font-medium ${aggregateStatus.color}`}>
							{aggregateStatus.message}
						</span>
					</div>
				</div>
			)}

			{!data.deployments || data.deployments.length === 0 ? (
				<div className="rounded-lg border bg-card p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-muted-foreground" />
					<h3 className="mt-4 text-lg font-medium">No deployments found</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						No deployments found for this commit.
					</p>
				</div>
			) : (
				<div className="space-y-4 min-w-0">
					{data.deployments.map((deployment) => {
						const statusDisplay = getStatusDisplay(deployment.status);
						const isRetrying = retryingDeployments.has(deployment.id);
						const canRetry =
							deployment.status === "failure" ||
							deployment.status === "success" ||
							deployment.status === "timeout";
						const deploymentUrl = deployment.project?.deploymentUrl;

						return (
							<div
								key={deployment.id}
								className="rounded-lg border bg-card p-6 min-w-0 overflow-hidden"
							>
								<div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4 min-w-0 overflow-hidden">
									<div className="flex-1 flex flex-col min-w-0 overflow-hidden">
										<div className="flex items-center gap-3 flex-wrap min-w-0">
											<div className="flex items-center gap-2 flex-shrink-0">
												<FolderGit2 className="h-4 w-4 text-muted-foreground" />
												<span className="font-medium">
													{deployment.project?.name || "Unknown Project"}
												</span>
											</div>
											<span
												className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold flex-shrink-0 ${statusDisplay.color}`}
											>
												<span>{statusDisplay.icon}</span>
												{statusDisplay.label}
											</span>
											{deploymentUrl && (
												<a
													href={`${protocol}://${deploymentUrl}--${deployment.commitSha.substring(0, 7)}.${config.customDomain}`}
													target="_blank"
													rel="noopener noreferrer"
													className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-blue-600 transition-colors flex-shrink-0"
													title="View SHA preview deployment"
													onClick={(e) => e.stopPropagation()}
												>
													<ExternalLink className="h-3 w-3" />
													Preview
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
													href={`/dashboard/${orgId}/${deployment.projectId}/deployments/${deployment.id}`}
												>
													<Eye className="h-3 w-3 mr-1" />
													View Details
												</Link>
											</Button>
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
