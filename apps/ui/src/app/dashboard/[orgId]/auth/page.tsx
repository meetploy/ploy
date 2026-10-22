import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationAuthClient,
	type AuthBindingsResponse,
	type ProjectsResponse,
} from "./auth-client";

interface OrgAuthPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrgAuthPage({ params }: OrgAuthPageProps) {
	const { orgId } = await params;

	// Prefetch the default view server-side so the projects list and auth
	// bindings render with real data instead of flashing a loading state. Keep
	// the query params in sync with the client's initial state in auth-client.
	const [initialProjectsData, initialAuthBindingsData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: {
				path: { id: orgId },
			},
		}),
		fetchServerData<AuthBindingsResponse>("GET", "/orgs/{id}/auth-bindings", {
			params: {
				path: { id: orgId },
				query: {},
			},
		}),
	]);

	return (
		<OrganizationAuthClient
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialAuthBindingsData={initialAuthBindingsData}
		/>
	);
}
