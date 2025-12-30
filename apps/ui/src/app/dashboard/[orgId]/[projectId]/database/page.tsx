import { fetchServerData } from "@/lib/server-api";

import { D1NotEnabled } from "./_components/d1-not-enabled";
import { DatabasePageClient } from "./_components/database-page-client";

interface Project {
	id: string;
	usesD1: boolean;
}

export default async function DatabasePage({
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

	if (!projectData?.project?.usesD1) {
		return <D1NotEnabled />;
	}

	return <DatabasePageClient projectId={projectId} />;
}
