import { cookies } from "next/headers";

import { AGENT_SETUP_DISMISSED_COOKIE } from "@/lib/agent-setup";
import { fetchServerData } from "@/lib/server-api";

import {
	OrganizationOverview,
	type DomainsResponse,
	type ProjectsResponse,
} from "./overview-client";

interface OrgOverviewPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrgOverviewPage({
	params,
}: OrgOverviewPageProps) {
	const { orgId } = await params;

	// Prefetch the default view server-side so the projects/domains lists render
	// with real data instead of flashing an empty state on a slow API. Keep the
	// query params in sync with the client's initial state in overview-client.
	const [initialProjectsData, initialDomainsData] = await Promise.all([
		fetchServerData<ProjectsResponse>("GET", "/orgs/{id}/projects", {
			params: {
				path: { id: orgId },
				query: {
					sort: "updatedAt",
					order: "desc",
					limit: "25",
					offset: "0",
				},
			},
		}),
		fetchServerData<DomainsResponse>("GET", "/orgs/{orgId}/domains", {
			params: { path: { orgId } },
		}),
	]);
	const cookieStore = await cookies();

	return (
		<OrganizationOverview
			orgId={orgId}
			initialProjectsData={initialProjectsData}
			initialDomainsData={initialDomainsData}
			showAgentSetup={!cookieStore.has(AGENT_SETUP_DISMISSED_COOKIE)}
		/>
	);
}
