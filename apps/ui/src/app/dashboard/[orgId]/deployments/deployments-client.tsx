"use client";

import {
	AlertCircle,
	CheckCircle2,
	GitBranch,
	GitCommit,
	Loader2,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";

import { DeploymentCard } from "@/components/deployment";
import { useApi } from "@/lib/fetch-client";
import { isDeploymentInProgress } from "@/lib/status-utils";

import { GlassContainer } from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type DeploymentsResponse =
	paths["/deployments/by-org/{orgId}"]["get"]["responses"][200]["content"]["application/json"];

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialDeploymentsData: DeploymentsResponse | null;
}

export function OrgDeploymentsClient({
	orgId,
	initialProjectsData,
	initialDeploymentsData,
}: Props) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();

	const commitSha = searchParams.get("commitSha") ?? undefined;
	const branch = searchParams.get("branch") ?? undefined;
	const projectIdFilter = searchParams.get("projectId") ?? undefined;

	const [retryingDeployments, setRetryingDeployments] = useState<Set<string>>(
		new Set(),
	);

	// Determine if we're in "commit view" mode (linked from GitHub)
	const isCommitView = !!commitSha && !!branch;

	// The server prefetches deployments for the unfiltered list only. Seed the
	// query with that data so the first render shows real content; filtered
	// queries fetch fresh on the client.
	const isDefaultDeploymentsQuery = !commitSha && !branch && !projectIdFilter;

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
			initialData: initialProjectsData ?? undefined,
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
					// In commit view the server returns only the latest deployment
					// per project, so re-runs replace earlier attempts and the
					// counts match the GitHub commit status.
					...(isCommitView && { latestPerProject: "true" as const }),
					limit: "50",
				},
			},
		},
		{
			enabled: !!orgId,
			refetchOnMount: true,
			refetchInterval: (query) =>
				query.state.data?.deployments.some((deployment) =>
					isDeploymentInProgress(deployment.status),
				)
					? 5000
					: false,
			initialData: isDefaultDeploymentsQuery
				? (initialDeploymentsData ?? undefined)
				: undefined,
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
		updateQueryParam("projectId", projectId ?? undefined);
	};

	// Get sorted projects for the filter dropdown
	const projects = (projectsData?.projects ?? [])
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

		// The commit-view query is latest-per-project, so each entry already
		// represents one project's current status.
		const projectDeployments = data.deployments;

		const allSuccess = projectDeployments.every((d) => d.status === "success");
		const anyFailure = projectDeployments.some(
			(d) => d.status === "failure" || d.status === "timeout",
		);
		const allCompleted = projectDeployments.every(
			(d) =>
				d.status === "success" ||
				d.status === "failure" ||
				d.status === "timeout",
		);

		if (allSuccess) {
			return {
				icon: <CheckCircle2 className="h-5 w-5 text-green-500" />,
				message: `All ${projectDeployments.length} projects deployed successfully`,
				color: "text-green-600 dark:text-green-400",
			};
		} else if (anyFailure && allCompleted) {
			const failedCount = projectDeployments.filter(
				(d) => d.status === "failure" || d.status === "timeout",
			).length;
			return {
				icon: <AlertCircle className="h-5 w-5 text-red-500" />,
				message: `${failedCount} of ${projectDeployments.length} projects failed`,
				color: "text-red-600 dark:text-red-400",
			};
		} else {
			const completedCount = projectDeployments.filter(
				(d) =>
					d.status === "success" ||
					d.status === "failure" ||
					d.status === "timeout",
			).length;
			return {
				icon: <Loader2 className="h-5 w-5 text-blue-500 animate-spin" />,
				message: `Deploying ${projectDeployments.length} project(s)... (${completedCount}/${projectDeployments.length} complete)`,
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
								value={projectIdFilter ?? ""}
								onChange={(e) => {
									handleProjectFilterChange(e.target.value);
								}}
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
				<GlassContainer rounded="xl" shadow="md" className="p-4">
					<div className="flex items-center gap-3">
						{aggregateStatus.icon}
						<span className={`font-medium ${aggregateStatus.color}`}>
							{aggregateStatus.message}
						</span>
					</div>
				</GlassContainer>
			)}

			{!data.deployments || data.deployments.length === 0 ? (
				<GlassContainer rounded="2xl" shadow="lg" className="p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-muted-foreground" />
					<h3 className="mt-4 text-lg font-medium">No deployments yet</h3>
					<p className="mt-2 text-sm text-muted-foreground">
						{isCommitView
							? "No deployments found for this commit."
							: "Deploy your projects by pushing to connected repositories."}
					</p>
				</GlassContainer>
			) : (
				<div className="space-y-4 min-w-0">
					{data.deployments.map((deployment) => {
						const canRetry =
							deployment.status === "failure" ||
							deployment.status === "success" ||
							deployment.status === "timeout";

						return (
							<DeploymentCard
								key={deployment.id}
								deployment={deployment}
								orgId={orgId}
								showProjectName={true}
								isRetrying={retryingDeployments.has(deployment.id)}
								canRetry={canRetry}
								onRetry={handleRetry}
							/>
						);
					})}
				</div>
			)}
		</div>
	);
}
