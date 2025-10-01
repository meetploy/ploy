import { fetchServerData } from "@/lib/server-api";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

export const CachingSettingsRsc = async ({
	_orgId,
	projectId,
}: {
	_orgId: string;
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

	// Handle null data cases
	if (!projectData) {
		return (
			<div className="space-y-2">
				<h3 className="text-lg font-medium">Request Caching</h3>
				<p className="text-muted-foreground text-sm">
					Unable to load caching settings. Please try again later.
				</p>
			</div>
		);
	}

	const _project = projectData.project;

	// For documentation projects, caching settings are not applicable
	return (
		<div className="space-y-2">
			<h3 className="text-lg font-medium">Request Caching</h3>
			<p className="text-muted-foreground text-sm">
				Caching settings are not applicable for documentation projects.
			</p>
		</div>
	);
};
