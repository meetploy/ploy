import { redirect } from "next/navigation";

import { fetchServerData } from "@/lib/server-api";

// Force dynamic rendering since this page uses cookies for authentication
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

export default async function BuildPage({
	params,
}: {
	params: Promise<{ deploymentId: string }>;
}) {
	const { deploymentId } = await params;

	// Fetch deployment data
	const deploymentData = await fetchServerData<DeploymentResponse | null>(
		"GET",
		`/deployments/${deploymentId}` as any,
	);

	// Redirect to login if not authenticated
	if (!deploymentData) {
		redirect("/login");
	}

	const { deployment } = deploymentData;

	// Determine status color and icon
	const getStatusDisplay = (status: string) => {
		switch (status) {
			case "success":
				return { color: "text-green-600", label: "Success", icon: "✓" };
			case "failure":
				return { color: "text-red-600", label: "Failed", icon: "✗" };
			case "pending":
			case "syncing":
			case "building":
			case "uploading":
				return { color: "text-yellow-600", label: "In Progress", icon: "⟳" };
			default:
				return { color: "text-gray-600", label: status, icon: "•" };
		}
	};

	const statusDisplay = getStatusDisplay(deployment.status);

	return (
		<div className="min-h-screen bg-gray-50 p-8">
			<div className="max-w-4xl mx-auto">
				<div className="bg-white rounded-lg shadow-sm border border-gray-200 p-8">
					<div className="flex items-start justify-between mb-6">
						<div>
							<h1 className="text-2xl font-bold text-gray-900 mb-2">
								Build Details
							</h1>
							<p className="text-sm text-gray-600">
								Repository:{" "}
								<span className="font-medium">
									{deployment.repository.fullName}
								</span>
							</p>
						</div>
						<div
							className={`flex items-center gap-2 px-4 py-2 rounded-full ${statusDisplay.color} bg-opacity-10`}
						>
							<span className="text-lg">{statusDisplay.icon}</span>
							<span className="font-semibold">{statusDisplay.label}</span>
						</div>
					</div>

					<div className="space-y-6">
						{/* Commit Information */}
						<div className="border-t border-gray-200 pt-4">
							<h2 className="text-lg font-semibold text-gray-900 mb-3">
								Commit Information
							</h2>
							<div className="bg-gray-50 rounded-lg p-4 space-y-2">
								<div className="flex justify-between">
									<span className="text-sm text-gray-600">Commit SHA:</span>
									<span className="text-sm font-mono text-gray-900">
										{deployment.commitSha.substring(0, 7)}
									</span>
								</div>
								<div className="flex justify-between">
									<span className="text-sm text-gray-600">Started:</span>
									<span className="text-sm text-gray-900">
										{deployment.startedAt
											? new Date(deployment.startedAt).toLocaleString()
											: "N/A"}
									</span>
								</div>
								{deployment.completedAt && (
									<div className="flex justify-between">
										<span className="text-sm text-gray-600">Completed:</span>
										<span className="text-sm text-gray-900">
											{new Date(deployment.completedAt).toLocaleString()}
										</span>
									</div>
								)}
							</div>
						</div>

						{/* Build Statistics */}
						<div className="border-t border-gray-200 pt-4">
							<h2 className="text-lg font-semibold text-gray-900 mb-3">
								Build Statistics
							</h2>
							<div className="grid grid-cols-2 gap-4">
								<div className="bg-blue-50 rounded-lg p-4">
									<div className="text-sm text-blue-600 mb-1">
										Files Processed
									</div>
									<div className="text-2xl font-bold text-blue-900">
										{deployment.filesProcessed}
									</div>
								</div>
								<div className="bg-green-50 rounded-lg p-4">
									<div className="text-sm text-green-600 mb-1">
										Files Uploaded
									</div>
									<div className="text-2xl font-bold text-green-900">
										{deployment.uploadedFiles}
									</div>
								</div>
							</div>
						</div>

						{/* Deployment URL */}
						{deployment.baseUrl && (
							<div className="border-t border-gray-200 pt-4">
								<h2 className="text-lg font-semibold text-gray-900 mb-3">
									Deployment URL
								</h2>
								<a
									href={deployment.baseUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="text-blue-600 hover:underline break-all"
								>
									{deployment.baseUrl}
								</a>
							</div>
						)}

						{/* Error Message */}
						{deployment.errorMessage && (
							<div className="border-t border-gray-200 pt-4">
								<h2 className="text-lg font-semibold text-red-900 mb-3">
									Error Details
								</h2>
								<div className="bg-red-50 border border-red-200 rounded-lg p-4">
									<p className="text-sm text-red-900 font-mono">
										{deployment.errorMessage}
									</p>
								</div>
							</div>
						)}

						{/* Build Logs */}
						{deployment.buildLogs && (
							<div className="border-t border-gray-200 pt-4">
								<h2 className="text-lg font-semibold text-gray-900 mb-3">
									Build Logs
								</h2>
								<div className="bg-gray-900 rounded-lg p-4 overflow-x-auto">
									<pre className="text-xs text-gray-100 font-mono whitespace-pre-wrap">
										{deployment.buildLogs}
									</pre>
								</div>
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
