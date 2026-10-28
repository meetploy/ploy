import { fetchServerData } from "@/lib/server-api";

import { DeployRulesSettings } from "./deploy-rules-settings";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

export const DeployRulesSettingsRsc = async ({
	projectId,
}: {
	projectId: string;
}) => {
	const projectData = await fetchServerData<ProjectData>(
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

	if (!projectData?.project) {
		return (
			<p className="text-muted-foreground text-sm">
				Unable to load project settings. Please try again later.
			</p>
		);
	}

	return (
		<DeployRulesSettings
			projectId={projectId}
			currentIgnoredBranches={projectData.project.deployIgnoredBranches ?? ""}
			currentSkipMarkers={projectData.project.deploySkipMarkers}
		/>
	);
};
