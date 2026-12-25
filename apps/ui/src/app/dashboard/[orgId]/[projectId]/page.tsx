import { DashboardContent } from "@/components/dashboard/dashboard-content";
import { fetchServerData } from "@/lib/server-api";

import type { PreviewNotice } from "@/lib/preview-notice";
import type { Project, Repository } from "@/lib/types";

export const dynamic = "force-dynamic";

interface DashboardPageProps {
	params: Promise<{ orgId: string; projectId: string }>;
}

export default async function Dashboard({ params }: DashboardPageProps) {
	const { orgId, projectId } = await params;

	const projectPath = { params: { path: { id: projectId } } };
	const [projectData, previewNoticeData] = await Promise.all([
		fetchServerData<{ project: Project }>("GET", "/projects/{id}", projectPath),
		fetchServerData<{ notice: PreviewNotice | null }>(
			"GET",
			"/projects/{id}/preview-notice",
			projectPath,
		),
	]);

	const project = projectData?.project ?? null;
	const repositoryId = project?.repositoryId;

	let repositoryData: { repository: Repository } | null = null;
	let installationData: { hasInstallation: boolean } | null = null;
	let deploymentsData: {
		deployments: Array<{
			id: string;
			status: string;
			branch: string;
			sanitizedBranch: string;
			commitSha: string;
			commitMessage: string | null;
			createdAt: string;
		}>;
	} | null = null;

	if (repositoryId) {
		[repositoryData, installationData, deploymentsData] = await Promise.all([
			fetchServerData<{ repository: Repository }>(
				"GET",
				"/repositories/{repositoryId}",
				{
					params: {
						path: {
							repositoryId,
						},
					},
				},
			),
			fetchServerData<{ hasInstallation: boolean }>(
				"GET",
				"/repositories/{repositoryId}/installation",
				{
					params: {
						path: {
							repositoryId,
						},
					},
				},
			),
			fetchServerData<{
				deployments: Array<{
					id: string;
					status: string;
					branch: string;
					sanitizedBranch: string;
					commitSha: string;
					commitMessage: string | null;
					createdAt: string;
				}>;
			}>("GET", "/deployments", {
				params: {
					query: {
						projectId,
						limit: "3",
					},
				},
			}),
		]);
	}

	return (
		<DashboardContent
			orgId={orgId}
			projectId={projectId}
			project={project}
			repository={repositoryData?.repository ?? null}
			hasInstallation={installationData?.hasInstallation ?? null}
			deployments={deploymentsData?.deployments ?? null}
			previewNotice={previewNoticeData?.notice ?? null}
		/>
	);
}
