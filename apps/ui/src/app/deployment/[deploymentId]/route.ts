import { redirect } from "next/navigation";

import { fetchServerData } from "@/lib/server-api";

interface DeploymentResponse {
	deployment: {
		id: string;
		repositoryId: string;
		repository: {
			id: string;
			name: string;
			fullName: string;
		};
	};
}

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ deploymentId: string }> },
) {
	const { deploymentId } = await params;

	// Fetch deployment to get repository info
	const deploymentData = await fetchServerData<DeploymentResponse | null>(
		"GET",
		`/deployments/${deploymentId}` as any,
	);

	if (!deploymentData) {
		redirect("/login");
	}

	// For now, redirect to a generic dashboard path
	// TODO: Get actual orgId and projectId from the repository/project relationship
	redirect(`/dashboard/deployments/${deploymentId}`);
}
