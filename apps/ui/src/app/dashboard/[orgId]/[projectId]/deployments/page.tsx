import { GitCommit, ExternalLink } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";

import { fetchServerData } from "@/lib/server-api";

export const dynamic = "force-dynamic";

interface Deployment {
	id: string;
	repositoryId: string;
	commitSha: string;
	status: string;
	errorMessage: string | null;
	filesProcessed: number;
	uploadedFiles: number;
	baseUrl: string | null;
	createdAt: string;
	repository: {
		id: string;
		name: string;
		fullName: string;
	};
}

interface DeploymentsResponse {
	deployments: Deployment[];
	total: number;
	limit: number;
	offset: number;
}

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

export default async function DeploymentsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	// Fetch project to get repository ID
	const projectData = await fetchServerData<{
		project: { id: string; repositoryId: string };
	} | null>("GET", `/projects/${projectId}` as any);

	if (!projectData) {
		redirect("/login");
	}

	const repositoryId = projectData.project.repositoryId;

	// Fetch deployments for the repository
	const data = await fetchServerData<DeploymentsResponse | null>(
		"GET",
		`/deployments?repositoryId=${repositoryId}` as any,
	);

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
						return (
							<Link
								key={deployment.id}
								href={`deployments/${deployment.id}`}
								className="block rounded-lg border bg-card p-6 transition-shadow hover:shadow-md"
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
										</div>
										<p className="mt-2 text-sm text-muted-foreground">
											{deployment.repository.fullName}
										</p>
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
										{deployment.baseUrl && (
											<a
												href={deployment.baseUrl}
												target="_blank"
												rel="noopener noreferrer"
												className="flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 hover:underline"
											>
												<ExternalLink className="h-3 w-3" />
												View Site
											</a>
										)}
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
							</Link>
						);
					})}
				</div>
			)}
		</div>
	);
}
