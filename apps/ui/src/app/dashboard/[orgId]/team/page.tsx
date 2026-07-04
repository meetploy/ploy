import { fetchServerData } from "@/lib/server-api";

import { OrganizationTeamClient, type MembersResponse } from "./team-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function OrgTeamPage({ params }: Props) {
	const { orgId } = await params;

	const initialMembersData = await fetchServerData<MembersResponse>(
		"GET",
		"/orgs/{id}/members",
		{ params: { path: { id: orgId } } },
	);

	return (
		<OrganizationTeamClient
			orgId={orgId}
			initialMembersData={initialMembersData}
		/>
	);
}
