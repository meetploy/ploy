import { fetchServerData } from "@/lib/server-api";

import { QueueNotEnabled } from "./_components/queue-not-enabled";
import { QueuePageClient } from "./_components/queue-page-client";

interface Project {
	id: string;
	usesQueue: boolean;
}

export default async function QueuePage({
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
		return <QueueNotEnabled />;
	}

	return <QueuePageClient projectId={projectId} />;
}
