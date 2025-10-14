import { getConfig } from "@/lib/config-server";
import { fetchServerData } from "@/lib/server-api";

import { DeploymentUrlSettings } from "./deployment-url-settings";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

export const DeploymentUrlSettingsRsc = async ({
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

	if (!projectData) {
		return (
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">
					Unable to load deployment URL settings. Please try again later.
				</p>
			</div>
		);
	}

	const project = projectData.project;
	const config = getConfig();

	return (
		<DeploymentUrlSettings
			projectId={projectId}
			currentDeploymentUrl={project.deploymentUrl || null}
			domain={config.customDomain}
		/>
	);
};
