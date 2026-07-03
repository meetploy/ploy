import { fetchServerData } from "@/lib/server-api";

import {
	OrgDeploymentsClient,
	type DeploymentsResponse,
	type ProjectsResponse,
} from "./deployments-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function OrgDeploymentsPage({ params }: Props) {
	const { orgId } = await params;

	// Prefetch the default (unfiltered) view server-side so the deployments and
	// project filter render with real data instead of flashing a loading state.
	// Keep the query params in sync with the client's default query in
	// deployments-client.
	const [initialProjectsData, initialDeploymentsData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: { path: { id: orgId } },
		}),
		fetchServerData<DeploymentsResponse>("GET", "/deployments/by-org/{orgId}", {
			params: { path: { orgId }, query: { limit: "50" } },
		}),
	]);

	return (
		<OrgDeploymentsClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialDeploymentsData={initialDeploymentsData}
		/>
	);
}
