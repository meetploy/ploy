"use client";

import { GitCommit, ExternalLink, RotateCw, GitBranch } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useState, useMemo } from "react";

import { Button } from "@/lib/components/button";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

const getStatusDisplay = (status: string) => {
	switch (status) {
		case "success":
			return {
				color:
					"bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
				label: "Success",
				icon: "✓",
			};
		case "failure":
			return {
				color: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
				label: "Failed",
				icon: "✗",
			};
		case "pending":
		case "syncing":
		case "building":
		case "uploading":
			return {
				color:
					"bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
				label: "In Progress",
				icon: "⟳",
			};
		default:
			return {
				color: "bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200",
				label: status,
				icon: "•",
			};
	}
};

export default function DeploymentsPage() {
	const { selectedProject } = useDashboardContext();
	const api = useApi();
	const params = useParams();
	const router = useRouter();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const [retryingDeployments, setRetryingDeployments] = useState<Set<string>>(
		new Set(),
	);
	const [selectedBranch, setSelectedBranch] = useState<string>("");

	const repositoryId = selectedProject?.repositoryId;

	// Fetch deployments with auto-refresh every 5s
	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/deployments",
		{
			params: {
				query: {
					repositoryId: repositoryId || "",
					...(selectedBranch && { branch: selectedBranch }),
					limit: "50",
				},
			},
		},
		{
			enabled: !!repositoryId,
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
		<div className="space-y-6">
			<div className="flex items-center justify-between">
				<h1 className="text-2xl font-bold">Deployments</h1>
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
				<div className="space-y-4">
					{data.deployments.map((deployment) => {
						const statusDisplay = getStatusDisplay(deployment.status);
						const isRetrying = retryingDeployments.has(deployment.id);
						const canRetry =
							deployment.status === "failure" ||
							deployment.status === "success";

						return (
							<div
								key={deployment.id}
								onClick={() =>
									router.push(
										`/dashboard/${orgId}/${projectId}/deployments/${deployment.id}`,
									)
								}
								className="block cursor-pointer rounded-lg border bg-card p-6 transition-shadow hover:shadow-md"
							>
								<div className="flex items-start justify-between">
									<div className="flex-1">
										<div className="flex items-center gap-3">
											<span
												className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold ${statusDisplay.color}`}
											>
												<span>{statusDisplay.icon}</span>
												{statusDisplay.label}
											</span>
											<span className="text-sm font-mono text-muted-foreground">
												{deployment.commitSha.substring(0, 7)}
											</span>
											<span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
												<GitBranch className="h-3 w-3" />
												{deployment.branch}
											</span>
										</div>
										{deployment.repository && (
											<p className="mt-2 text-sm text-muted-foreground">
												{deployment.repository.fullName}
											</p>
										)}
										{deployment.errorMessage && (
											<p className="mt-2 text-sm text-red-600 dark:text-red-400">
												{deployment.errorMessage}
											</p>
										)}
									</div>
									<div className="flex flex-col items-end gap-2">
										<span className="text-xs text-muted-foreground">
											{new Date(deployment.createdAt).toLocaleString()}
										</span>
										<div className="flex items-center gap-2">
											{deployment.url && (
												<a
													href={deployment.url}
													target="_blank"
													rel="noopener noreferrer"
													className="flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 hover:underline"
													onClick={(e) => e.stopPropagation()}
												>
													<ExternalLink className="h-3 w-3" />
													View Site
												</a>
											)}
											{canRetry && (
												<Button
													variant="outline"
													size="sm"
													disabled={isRetrying}
													onClick={(e) => handleRetry(deployment.id, e)}
													className="h-7 text-xs"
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
								<div className="mt-4 grid grid-cols-2 gap-4 text-sm">
									<div>
										<span className="text-muted-foreground">
											Files Processed:
										</span>
										<span className="ml-2 font-medium">
											{deployment.filesProcessed}
										</span>
									</div>
									<div>
										<span className="text-muted-foreground">
											Files Uploaded:
										</span>
										<span className="ml-2 font-medium">
											{deployment.uploadedFiles}
										</span>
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
