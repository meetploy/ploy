import { fetchServerData } from "@/lib/server-api";

import { DefaultBranchSettings } from "./default-branch-settings";

import type { Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

interface RepositoryData {
	repository: {
		id: string;
		defaultBranch: string;
	};
}

export const DefaultBranchSettingsRsc = async ({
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

	if (!projectData?.project?.repositoryId) {
		return (
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">
					No repository is connected to this project.
				</p>
			</div>
		);
	}

	const repositoryData = await fetchServerData<RepositoryData>(
		"GET",
		"/repositories/{repositoryId}",
		{
			params: {
				path: {
					repositoryId: projectData.project.repositoryId,
				},
			},
		},
	);

	if (!repositoryData) {
		return (
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">
					Unable to load repository settings. Please try again later.
				</p>
			</div>
		);
	}

	return (
		<DefaultBranchSettings
			repositoryId={repositoryData.repository.id}
			currentDefaultBranch={repositoryData.repository.defaultBranch}
		/>
	);
};
