import { MoveProjectSettings } from "@/components/settings/move-project-settings";
import { fetchServerData } from "@/lib/server-api";

import { canManageOrganization } from "@meetploy/shared";

import type { Project, Organization } from "@/lib/types";

interface ProjectData {
	project: Project;
}

interface OrganizationsData {
	organizations: Organization[];
}

export const MoveProjectSettingsRsc = async ({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId: string;
}) => {
	const [projectData, organizationsData] = await Promise.all([
		fetchServerData<ProjectData>("GET", "/projects/{id}", {
			params: {
				path: {
					id: projectId,
				},
			},
		}),
		fetchServerData<OrganizationsData>("GET", "/orgs"),
	]);

	if (!projectData || !organizationsData) {
		return (
			<div className="space-y-2">
				<h3 className="text-lg font-medium">Move Project</h3>
				<p className="text-muted-foreground text-sm">
					Unable to load project settings. Please try again later.
				</p>
			</div>
		);
	}

	const project = projectData.project;

	const currentOrganization = organizationsData.organizations.find(
		(o) => o.id === orgId,
	);

	// Only owners and admins of the current organization can move the project
	if (
		!currentOrganization ||
		!canManageOrganization(currentOrganization.userRole)
	) {
		return null;
	}

	// Only offer organizations where the user can manage projects as a target
	const otherOrganizations = organizationsData.organizations.filter(
		(o) => o.id !== orgId && canManageOrganization(o.userRole),
	);

	return (
		<MoveProjectSettings
			orgId={orgId}
			projectId={projectId}
			projectName={project.name}
			organizations={otherOrganizations}
		/>
	);
};
