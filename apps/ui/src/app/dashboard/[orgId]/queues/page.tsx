import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationQueuesClient,
	type ProjectsResponse,
	type QueuesResponse,
} from "./queues-client";

interface OrgQueuesPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrgQueuesPage({ params }: OrgQueuesPageProps) {
	const { orgId } = await params;

	// Prefetch the default view server-side (all projects) so the queues list
	// renders with real data instead of flashing a loading state. Keep the query
	// params in sync with the client's initial state in queues-client.
	const [initialProjectsData, initialQueuesData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: {
				path: { id: orgId },
			},
		}),
		fetchServerData<QueuesResponse>("GET", "/orgs/{id}/queues", {
			params: {
				path: { id: orgId },
				query: {},
			},
		}),
	]);

	return (
		<OrganizationQueuesClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialQueuesData={initialQueuesData}
		/>
	);
}
