import { fetchServerData } from "@/lib/server-api";

import { StateNotConfigured } from "./_components/state-not-configured";
import { StatePageClient } from "./_components/state-page-client";

interface StateBinding {
	id: string;
	bindingName: string;
	stateId: string;
	stateName: string;
}

export default async function StatePage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const bindingsData = await fetchServerData<{ bindings: StateBinding[] }>(
		"GET",
		"/projects/{id}/state-bindings" as any,
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <StateNotConfigured />;
	}

	return (
		<StatePageClient projectId={projectId} bindings={bindingsData.bindings} />
	);
}
