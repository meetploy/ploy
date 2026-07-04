import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationCronsClient,
	type BindingsResponse,
	type ProjectsResponse,
} from "./crons-client";

interface OrgCronsPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrgCronsPage({ params }: OrgCronsPageProps) {
	const { orgId } = await params;

	// Prefetch the default view server-side so the crons page renders with real
	// data instead of flashing a loading state on a slow API. Keep the query
	// params in sync with the client's initial state in crons-client.
	const [initialProjectsData, initialBindingsData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: {
				path: { id: orgId },
			},
		}),
		fetchServerData<BindingsResponse>("GET", "/orgs/{id}/cron-bindings", {
			params: {
				path: { id: orgId },
				query: {},
			},
		}),
	]);

	return (
		<OrganizationCronsClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialBindingsData={initialBindingsData}
		/>
	);
}
