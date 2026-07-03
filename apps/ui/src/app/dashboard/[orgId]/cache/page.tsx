import { fetchServerData } from "@/lib/server-api";

import { OrganizationCacheClient, type ProjectsResponse } from "./cache-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function OrganizationCachePage({ params }: Props) {
	const { orgId } = await params;

	const initialProjectsData = await fetchServerData<ProjectsResponse>(
		"GET",
		"/orgs/{id}/projects",
		{ params: { path: { id: orgId } } },
	);

	return (
		<OrganizationCacheClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
		/>
	);
}
