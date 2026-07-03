import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationFileStorageClient,
	type ProjectsResponse,
} from "./file-storage-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function OrgFileStoragePage({ params }: Props) {
	const { orgId } = await params;

	const initialProjectsData = await fetchServerData<ProjectsResponse>(
		"GET",
		"/orgs/{id}/projects",
		{ params: { path: { id: orgId } } },
	);

	return (
		<OrganizationFileStorageClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
		/>
	);
}
