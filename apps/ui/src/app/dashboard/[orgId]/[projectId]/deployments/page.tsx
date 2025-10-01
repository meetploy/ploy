"use client";

import { GitCommit, ExternalLink } from "lucide-react";
import Link from "next/link";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

export default function DeploymentsPage() {
	const { selectedProject } = useDashboardContext();
	const api = useApi();

	const repositoryId = selectedProject?.repositoryId;

	// Fetch deployments for the repository
	// Note: /deployments endpoint not in OpenAPI spec (uses regular .get() not .openapi())
	const deploymentsQuery = api.useQuery as any;
	const { data, isLoading, error } = deploymentsQuery(
		"get",
		"/deployments",
		{
			params: {
				query: {
					repositoryId: repositoryId || "",
				},
			},
		},
		{
			enabled: !!repositoryId,
		},
	);

	const getStatusDisplay = (status: string) => {
		switch (status) {
			case "success":
				return {
					color: "bg-green-100 text-green-800",
					label: "Success",
					icon: "✓",
				};
			case "failure":
				return {
					color: "bg-red-100 text-red-800",
					label: "Failed",
					icon: "✗",
				};
			case "pending":
			case "syncing":
			case "building":
			case "uploading":
				return {
					color: "bg-yellow-100 text-yellow-800",
					label: "In Progress",
					icon: "⟳",
				};
			default:
				return { color: "bg-gray-100 text-gray-800", label: status, icon: "•" };
		}
	};

	if (isLoading) {
		return (
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h1 className="text-2xl font-bold text-gray-900">Deployments</h1>
				</div>
				<div className="text-sm text-gray-600">Loading deployments...</div>
			</div>
		);
	}

	if (error) {
		return (
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h1 className="text-2xl font-bold text-gray-900">Deployments</h1>
				</div>
				<div className="text-sm text-red-600">
					Failed to load deployments. Please try again later.
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between">
				<h1 className="text-2xl font-bold text-gray-900">Deployments</h1>
			</div>

			{!data?.deployments || data.deployments.length === 0 ? (
				<div className="rounded-lg border border-gray-200 bg-white p-8 text-center">
					<GitCommit className="mx-auto h-12 w-12 text-gray-400" />
					<h3 className="mt-4 text-lg font-medium text-gray-900">
						No deployments yet
					</h3>
					<p className="mt-2 text-sm text-gray-600">
						Deploy your documentation by pushing to your connected repository.
					</p>
				</div>
			) : (
				<div className="space-y-4">
					{data.deployments.map((deployment) => {
						const statusDisplay = getStatusDisplay(deployment.status);
						return (
							<Link
								key={deployment.id}
								href={`/build/${deployment.id}`}
								className="block rounded-lg border border-gray-200 bg-white p-6 transition-shadow hover:shadow-md"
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
											<span className="text-sm font-mono text-gray-600">
												{deployment.commitSha.substring(0, 7)}
											</span>
										</div>
										<p className="mt-2 text-sm text-gray-600">
											{deployment.repository.fullName}
										</p>
										{deployment.errorMessage && (
											<p className="mt-2 text-sm text-red-600">
												{deployment.errorMessage}
											</p>
										)}
									</div>
									<div className="flex flex-col items-end gap-2">
										<span className="text-xs text-gray-500">
											{new Date(deployment.createdAt).toLocaleString()}
										</span>
										{deployment.baseUrl && (
											<a
												href={deployment.baseUrl}
												target="_blank"
												rel="noopener noreferrer"
												className="flex items-center gap-1 text-xs text-blue-600 hover:underline"
												onClick={(e) => e.stopPropagation()}
											>
												<ExternalLink className="h-3 w-3" />
												View Site
											</a>
										)}
									</div>
								</div>
								<div className="mt-4 grid grid-cols-2 gap-4 text-sm">
									<div>
										<span className="text-gray-600">Files Processed:</span>
										<span className="ml-2 font-medium text-gray-900">
											{deployment.filesProcessed}
										</span>
									</div>
									<div>
										<span className="text-gray-600">Files Uploaded:</span>
										<span className="ml-2 font-medium text-gray-900">
											{deployment.uploadedFiles}
										</span>
									</div>
								</div>
							</Link>
						);
					})}
				</div>
			)}
		</div>
	);
}
