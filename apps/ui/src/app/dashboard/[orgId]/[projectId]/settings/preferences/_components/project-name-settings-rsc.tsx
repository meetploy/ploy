import { fetchServerData } from "@/lib/server-api";

import { ProjectNameSettings } from "./project-name-settings";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

export const ProjectNameSettingsRsc = async ({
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
					Unable to load project name settings. Please try again later.
				</p>
			</div>
		);
	}

	const project = projectData.project;

	return (
		<ProjectNameSettings projectId={projectId} currentName={project.name} />
	);
};
