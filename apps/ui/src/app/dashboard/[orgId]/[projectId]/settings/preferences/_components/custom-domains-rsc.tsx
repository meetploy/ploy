import { getConfig } from "@/lib/config-server";
import { fetchServerData } from "@/lib/server-api";

import { CustomDomainsSettings } from "./custom-domains";

import type { Organization, Project } from "@/lib/types";

interface ProjectData {
	project: Project;
}

interface CustomDomain {
	id: string;
	createdAt: string;
	updatedAt: string;
	projectId: string;
	domain: string;
	branch: string;
	verified: boolean;
	verifiedAt: string | null;
}

interface CustomDomainsData {
	domains: CustomDomain[];
}

interface Repository {
	id: string;
	createdAt: string;
	updatedAt: string;
	githubId: number;
	name: string;
	fullName: string;
	description: string | null;
	private: boolean;
	defaultBranch: string;
	language: string | null;
	stargazersCount: number;
	forksCount: number;
	openIssuesCount: number;
	url: string;
	cloneUrl: string;
	sshUrl: string;
	pushedAt: string | null;
	userId: string;
	githubInstallationId: string | null;
	status: string;
	syncEnabled: boolean;
	lastSyncAt: string | null;
}

interface RepositoryData {
	repository: Repository;
}

interface OrganizationData {
	organization: Organization;
}

export const CustomDomainsSettingsRsc = async ({
	projectId,
	orgId,
}: {
	projectId: string;
	orgId: string;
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
					Unable to load project data. Please try again later.
				</p>
			</div>
		);
	}

	const project = projectData.project;

	const organizationData = await fetchServerData<OrganizationData>(
		"GET",
		"/orgs/{id}",
		{
			params: {
				path: {
					id: orgId,
				},
			},
		},
	);

	const organizationPlan = organizationData?.organization?.plan || "free";

	let defaultBranch = "main";
	if (project.repositoryId) {
		const repositoryData = await fetchServerData<RepositoryData>(
			"GET",
			"/repositories/{repositoryId}",
			{
				params: {
					path: {
						repositoryId: project.repositoryId,
					},
				},
			},
		);
		defaultBranch = repositoryData?.repository?.defaultBranch || "main";
	}

	const domainsData = await fetchServerData<CustomDomainsData>(
		"GET",
		"/custom-domains/{projectId}",
		{
			params: {
				path: {
					projectId,
				},
			},
		},
	);

	const domains = domainsData?.domains || [];
	const config = getConfig();

	return (
		<CustomDomainsSettings
			projectId={projectId}
			orgId={orgId}
			initialDomains={domains}
			defaultBranch={defaultBranch}
			customDomainTarget={config.customDomain}
			organizationPlan={organizationPlan}
		/>
	);
};
