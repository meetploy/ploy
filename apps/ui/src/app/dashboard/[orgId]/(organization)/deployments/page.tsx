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
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";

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
	const router = useRouter();

	const orgId = params.orgId as string;
	const commitSha = searchParams.get("commitSha") || undefined;
	const branch = searchParams.get("branch") || undefined;
	const projectIdFilter = searchParams.get("projectId") || undefined;

	const [retryingDeployments, setRetryingDeployments] = useState<Set<string>>(
		new Set(),
	);

	const protocol =
		process.env.NEXT_PUBLIC_USE_LOCAL === "true" ? "http" : "https";

	// Determine if we're in "commit view" mode (linked from GitHub)
	const isCommitView = !!commitSha && !!branch;

	// Fetch all projects in the org for the filter dropdown
	const { data: projectsData } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: { id: orgId },
			},
		},
		{
			enabled: !!orgId,
		},
	);

	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/deployments/by-org/{orgId}",
		{
			params: {
				path: { orgId },
				query: {
					...(commitSha && { commitSha }),
					...(branch && { branch }),
					...(projectIdFilter && { projectId: projectIdFilter }),
					limit: "50",
				},
			},
		},
		{
			enabled: !!orgId,
			refetchOnMount: true,
			refetchInterval: 5000,
		},
	);

	// Update URL query params when filter changes
	const updateQueryParam = useCallback(
		(key: string, value: string | undefined) => {
			const newParams = new URLSearchParams(searchParams.toString());
			if (value) {
				newParams.set(key, value);
			} else {
				newParams.delete(key);
			}
			const queryString = newParams.toString();
			router.push(
				`/dashboard/${orgId}/deployments${queryString ? `?${queryString}` : ""}`,
			);
		},
		[orgId, router, searchParams],
	);

	const handleProjectFilterChange = (projectId: string) => {
		updateQueryParam("projectId", projectId || undefined);
	};

	// Get sorted projects for the filter dropdown
	const projects = (projectsData?.projects || [])
		.map((p) => ({ id: p.id, name: p.name }))
		.sort((a, b) => a.name.localeCompare(b.name));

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

	// Calculate aggregate status (only for commit view)
	const getAggregateStatus = () => {
		if (!isCommitView || !data?.deployments || data.deployments.length === 0) {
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
				<div className="flex items-center justify-between">
					<h1 className="text-2xl font-bold">
						{isCommitView ? "Commit Deployments" : "Deployments"}
					</h1>
					{!isCommitView && projects.length > 0 && (
						<div className="flex items-center gap-2">
							<label
								htmlFor="project-filter"
								className="text-sm text-muted-foreground"
							>
								Project:
							</label>
							<select
								id="project-filter"
								value={projectIdFilter || ""}
								onChange={(e) => handleProjectFilterChange(e.target.value)}
								className="rounded-md border border-input bg-background px-3 py-2 text-sm"
							>
								<option value="">All projects</option>
								{projects.map((project) => (
									<option key={project.id} value={project.id}>
										{project.name}
									</option>
								))}
							</select>
						</div>
					)}
				</div>
				{isCommitView && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<div className="flex items-center gap-1">
							<GitCommit className="h-4 w-4" />
							<span className="font-mono">{commitSha?.substring(0, 7)}</span>
						</div>
						<div className="flex items-center gap-1">
							<GitBranch className="h-4 w-4" />
							<span>{branch}</span>
						</div>
					</div>
				)}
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
					<h3 className="mt-4 text-lg font-medium">No deployments yet</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						{isCommitView
							? "No deployments found for this commit."
							: "Deploy your projects by pushing to connected repositories."}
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
												<Link
													href={`/dashboard/${orgId}/${deployment.projectId}`}
													className="font-medium hover:underline"
												>
													{deployment.project?.name || "Unknown Project"}
												</Link>
											</div>
											<span
												className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold flex-shrink-0 ${statusDisplay.color}`}
											>
												<span>{statusDisplay.icon}</span>
												{statusDisplay.label}
											</span>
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
