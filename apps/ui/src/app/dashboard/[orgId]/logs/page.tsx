import { fetchServerData } from "@/lib/server-api";

import { OrganizationLogsClient, type ProjectsResponse } from "./logs-client";

interface OrgLogsPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrganizationLogsPage({
	params,
}: OrgLogsPageProps) {
	const { orgId } = await params;

	// Prefetch the projects list server-side so the project selector renders with
	// real data instead of flashing a loading/empty state. Log and deployment
	// queries stay client-side since they depend on client-selected state.
	const initialProjectsData = await fetchServerData<ProjectsResponse>(
		"GET",
		"/orgs/{id}/projects",
		{
			params: { path: { id: orgId } },
		},
	);

	return (
		<OrganizationLogsClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
		/>
	);
}
