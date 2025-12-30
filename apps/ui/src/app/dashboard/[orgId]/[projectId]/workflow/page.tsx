import { fetchServerData } from "@/lib/server-api";

import { WorkflowNotEnabled } from "./_components/workflow-not-enabled";
import { WorkflowPageClient } from "./_components/workflow-page-client";

interface Project {
	id: string;
	usesQueue: boolean;
}

export default async function WorkflowPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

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

	if (!projectData?.project?.usesQueue) {
		return <WorkflowNotEnabled />;
	}

	return <WorkflowPageClient projectId={projectId} />;
}
