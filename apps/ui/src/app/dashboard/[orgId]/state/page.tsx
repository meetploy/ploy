import { fetchServerData } from "@/lib/server-api";

import { OrganizationStateClient, type ProjectsResponse } from "./state-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function OrganizationStatePage({ params }: Props) {
	const { orgId } = await params;

	const initialProjectsData = await fetchServerData<ProjectsResponse>(
		"GET",
		"/orgs/{id}/projects",
		{ params: { path: { id: orgId } } },
	);

	return (
		<OrganizationStateClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
		/>
	);
}
