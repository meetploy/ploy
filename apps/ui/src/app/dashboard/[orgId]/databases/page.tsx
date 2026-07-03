import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationDatabasesClient,
	type DatabasesResponse,
	type ProjectsResponse,
} from "./databases-client";

interface OrgDatabasesPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrganizationDatabasesPage({
	params,
}: OrgDatabasesPageProps) {
	const { orgId } = await params;

	// Prefetch the default view server-side (all projects, no project filter) so
	// the databases page renders with real data instead of flashing a loading
	// state on a slow API. Keep the query params in sync with the client's initial
	// state in databases-client.
	const [initialProjectsData, initialDatabasesData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: {
				path: { id: orgId },
			},
		}),
		fetchServerData<DatabasesResponse>("GET", "/orgs/{id}/databases", {
			params: {
				path: { id: orgId },
				query: {
					projectId: undefined,
				},
			},
		}),
	]);

	return (
		<OrganizationDatabasesClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialDatabasesData={initialDatabasesData}
		/>
	);
}
