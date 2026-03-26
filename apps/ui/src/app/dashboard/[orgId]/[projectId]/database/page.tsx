import { fetchServerData } from "@/lib/server-api";

import { DatabasePageClient } from "./_components/database-page-client";
import { DatabaseNotConfigured } from "./_components/db-not-enabled";

interface Organization {
	id: string;
	plan: string;
}

interface DatabaseBinding {
	id: string;
	bindingName: string;
	databaseId: string;
	databaseName: string;
	region: string;
}

export default async function DatabasePage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;

	const bindingsData = await fetchServerData<{ bindings: DatabaseBinding[] }>(
		"GET",
		"/projects/{id}/database-bindings",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <DatabaseNotConfigured />;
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

	const organizationPlan = organizationData?.organization?.plan ?? "free";

	return (
		<DatabasePageClient
			orgId={orgId}
			projectId={projectId}
			organizationPlan={organizationPlan}
			bindings={bindingsData.bindings}
		/>
	);
}
