import { fetchServerData } from "@/lib/server-api";

import { QueuesNotConfigured } from "./_components/queues-not-configured";
import { QueuesPageClient } from "./_components/queues-page-client";

interface QueueBinding {
	id: string;
	bindingName: string;
	queueId: string;
	queueName: string;
	maxAttempts: number;
	visibilityTimeoutSeconds: number;
}

export default async function QueuesPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const bindingsData = await fetchServerData<{ bindings: QueueBinding[] }>(
		"GET",
		"/projects/{id}/queue-bindings",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <QueuesNotConfigured />;
	}

	return (
		<QueuesPageClient projectId={projectId} bindings={bindingsData.bindings} />
	);
}
