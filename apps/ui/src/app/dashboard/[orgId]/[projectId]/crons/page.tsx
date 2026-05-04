import { fetchServerData } from "@/lib/server-api";

import { CronsNotConfigured } from "./_components/crons-not-configured";
import { CronsPageClient } from "./_components/crons-page-client";

interface CronBinding {
	id: string;
	bindingName: string;
	cronExpression: string;
	deploymentHost: string | null;
}

export default async function CronsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const bindingsData = await fetchServerData<{ bindings: CronBinding[] }>(
		"GET",
		"/projects/{id}/cron-bindings",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <CronsNotConfigured />;
	}

	return (
		<CronsPageClient projectId={projectId} bindings={bindingsData.bindings} />
	);
}
