import { fetchServerData } from "@/lib/server-api";

import { BuildCommandSettings } from "./build-command-settings";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

export const BuildCommandSettingsRsc = async ({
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
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">
					Unable to load project settings. Please try again later.
				</p>
			</div>
		);
	}

	return (
		<BuildCommandSettings
			projectId={projectId}
			currentBuildCommand={projectData.project.buildCommand || ""}
			currentBuildCommandInInstallBase={
				projectData.project.buildCommandInInstallBase || false
			}
		/>
	);
};
