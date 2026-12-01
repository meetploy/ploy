import { fetchServerData } from "@/lib/server-api";

import { DeploymentProtectionSettings } from "./deployment-protection-settings";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

export const DeploymentProtectionSettingsRsc = async ({
	projectId,
}: {
	projectId: string;
}) => {
	const projectData = await fetchServerData<ProjectData>(
		"GET",
		"/projects/{id}",
		{ params: { path: { id: projectId } } },
	);

	if (!projectData) {
		return (
			<p className="text-muted-foreground text-sm">
				Unable to load deployment protection settings. Please try again later.
			</p>
		);
	}

	return (
		<DeploymentProtectionSettings
			projectId={projectId}
			currentProtection={projectData.project.deploymentProtection}
		/>
	);
};
