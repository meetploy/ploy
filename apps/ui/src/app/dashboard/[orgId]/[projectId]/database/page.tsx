import { fetchServerData } from "@/lib/server-api";

import { D1NotEnabled } from "./_components/d1-not-enabled";
import { DatabasePageClient } from "./_components/database-page-client";

interface Project {
	id: string;
	usesD1: boolean;
}

interface Organization {
	id: string;
	plan: string;
}

export default async function DatabasePage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;

	const projectData = await fetchServerData<{ project: Project }>(
		"GET",
		"/projects/{id}",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!projectData?.project?.usesD1) {
		return <D1NotEnabled />;
	}

	const organizationData = await fetchServerData<{
		organization: Organization;
	}>("GET", "/orgs/{id}", {
		params: {
			path: {
				id: orgId,
			},
		},
	});

	const organizationPlan = organizationData?.organization?.plan || "free";

	return (
		<DatabasePageClient
			projectId={projectId}
			organizationPlan={organizationPlan}
		/>
	);
}
