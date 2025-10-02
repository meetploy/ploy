import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";

import { Button } from "@/lib/components/button";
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
	buildLogs: string | null;
	createdAt: string;
	updatedAt: string;
	startedAt: string | null;
	completedAt: string | null;
	repository: {
		id: string;
		name: string;
		fullName: string;
	};
}

interface DeploymentResponse {
	deployment: Deployment;
}

const getStatusDisplay = (status: string) => {
	switch (status) {
		case "success":
			return {
				color: "text-green-600 dark:text-green-400",
				bgColor: "bg-green-50 dark:bg-green-950",
				label: "Success",
				icon: "✓",
			};
		case "failure":
			return {
				color: "text-red-600 dark:text-red-400",
				bgColor: "bg-red-50 dark:bg-red-950",
				label: "Failed",
				icon: "✗",
			};
		case "pending":
		case "syncing":
		case "building":
		case "uploading":
			return {
				color: "text-yellow-600 dark:text-yellow-400",
				bgColor: "bg-yellow-50 dark:bg-yellow-950",
				label: "In Progress",
				icon: "⟳",
			};
		default:
			return {
				color: "text-muted-foreground",
				bgColor: "bg-muted",
				label: status,
				icon: "•",
			};
	}
};

export default async function DeploymentDetailPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string; deploymentId: string }>;
}) {
	const { orgId, projectId, deploymentId } = await params;

	const data = await fetchServerData<DeploymentResponse | null>(
		"GET",
		`/deployments/${deploymentId}` as any,
	);

	if (!data) {
		redirect("/login");
	}

	const { deployment } = data;
	const statusDisplay = getStatusDisplay(deployment.status);

	return (
		<div className="space-y-6">
			<div className="flex items-center gap-4 mb-4">
				<Button asChild variant="outline" size="sm">
					<Link href={`/dashboard/${orgId}/${projectId}/deployments`}>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back to Deployments
					</Link>
				</Button>
				<h1 className="text-2xl font-bold">Build Details</h1>
			</div>

			<div className="rounded-lg border bg-card p-8">
				<div className="flex items-start justify-between mb-6">
					<div>
						<p className="text-sm text-muted-foreground">
							Repository:{" "}
							<span className="font-medium">
								{deployment.repository.fullName}
							</span>
						</p>
					</div>
					<div
						className={`flex items-center gap-2 px-4 py-2 rounded-full ${statusDisplay.color} ${statusDisplay.bgColor}`}
					>
						<span className="text-lg">{statusDisplay.icon}</span>
						<span className="font-semibold">{statusDisplay.label}</span>
					</div>
				</div>

				<div className="space-y-6">
					{/* Commit Information */}
					<div className="border-t pt-4">
						<h2 className="text-lg font-semibold mb-3">Commit Information</h2>
						<div className="bg-muted rounded-lg p-4 space-y-2">
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">
									Commit SHA:
								</span>
								<span className="text-sm font-mono">
									{deployment.commitSha.substring(0, 7)}
								</span>
							</div>
							<div className="flex justify-between">
								<span className="text-sm text-muted-foreground">Started:</span>
								<span className="text-sm">
									{deployment.startedAt
										? new Date(deployment.startedAt).toLocaleString()
										: "N/A"}
								</span>
							</div>
							{deployment.completedAt && (
								<div className="flex justify-between">
									<span className="text-sm text-muted-foreground">
										Completed:
									</span>
									<span className="text-sm">
										{new Date(deployment.completedAt).toLocaleString()}
									</span>
								</div>
							)}
						</div>
					</div>

					{/* Build Statistics */}
					<div className="border-t pt-4">
						<h2 className="text-lg font-semibold mb-3">Build Statistics</h2>
						<div className="grid grid-cols-2 gap-4">
							<div className="bg-blue-50 dark:bg-blue-950 rounded-lg p-4">
								<div className="text-sm text-blue-600 dark:text-blue-400 mb-1">
									Files Processed
								</div>
								<div className="text-2xl font-bold text-blue-900 dark:text-blue-100">
									{deployment.filesProcessed}
								</div>
							</div>
							<div className="bg-green-50 dark:bg-green-950 rounded-lg p-4">
								<div className="text-sm text-green-600 dark:text-green-400 mb-1">
									Files Uploaded
								</div>
								<div className="text-2xl font-bold text-green-900 dark:text-green-100">
									{deployment.uploadedFiles}
								</div>
							</div>
						</div>
					</div>

					{/* Deployment URL */}
					{deployment.baseUrl && (
						<div className="border-t pt-4">
							<h2 className="text-lg font-semibold mb-3">Deployment URL</h2>
							<a
								href={deployment.baseUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="text-blue-600 dark:text-blue-400 hover:underline break-all"
							>
								{deployment.baseUrl}
							</a>
						</div>
					)}

					{/* Error Message */}
					{deployment.errorMessage && (
						<div className="border-t pt-4">
							<h2 className="text-lg font-semibold text-red-900 dark:text-red-100 mb-3">
								Error Details
							</h2>
							<div className="bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-lg p-4">
								<p className="text-sm text-red-900 dark:text-red-100 font-mono">
									{deployment.errorMessage}
								</p>
							</div>
						</div>
					)}

					{/* Build Logs */}
					{deployment.buildLogs && (
						<div className="border-t pt-4">
							<h2 className="text-lg font-semibold mb-3">Build Logs</h2>
							<div className="bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto">
								<pre className="text-xs text-gray-100 font-mono whitespace-pre-wrap">
									{deployment.buildLogs}
								</pre>
							</div>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
