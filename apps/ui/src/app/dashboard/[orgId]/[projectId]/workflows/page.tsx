import { fetchServerData } from "@/lib/server-api";

import { WorkflowsNotConfigured } from "./_components/workflows-not-configured";
import { WorkflowsPageClient } from "./_components/workflows-page-client";

interface WorkflowBinding {
	id: string;
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

export default async function WorkflowsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const bindingsData = await fetchServerData<{ bindings: WorkflowBinding[] }>(
		"GET",
		"/projects/{id}/workflow-bindings",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <WorkflowsNotConfigured />;
	}

	return (
		<WorkflowsPageClient
			projectId={projectId}
			bindings={bindingsData.bindings}
		/>
	);
}
