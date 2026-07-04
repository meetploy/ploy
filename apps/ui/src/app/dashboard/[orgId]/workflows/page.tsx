import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationWorkflowsClient,
	type ProjectsResponse,
	type WorkflowsResponse,
} from "./workflows-client";

interface OrgWorkflowsPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrgWorkflowsPage({
	params,
}: OrgWorkflowsPageProps) {
	const { orgId } = await params;

	// Prefetch the default view server-side so the projects/workflows lists
	// render with real data instead of flashing a loading state on a slow API.
	// Keep the query params in sync with the client's initial state in
	// workflows-client (no project filter).
	const [initialProjectsData, initialWorkflowsData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: {
				path: { id: orgId },
			},
		}),
		fetchServerData<WorkflowsResponse>("GET", "/orgs/{id}/workflows", {
			params: {
				path: { id: orgId },
				query: {},
			},
		}),
	]);

	return (
		<OrganizationWorkflowsClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialWorkflowsData={initialWorkflowsData}
		/>
	);
}
