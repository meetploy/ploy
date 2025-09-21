import { notFound } from "next/navigation";
import { Suspense } from "react";

import { ProjectPageClient } from "@/components/project/project-page-client";
import { fetchServerData } from "@/lib/server-api";

import type { Project, Repository } from "@/lib/types";

export const dynamic = "force-dynamic";

interface ProjectPageProps {
	params: Promise<{ orgId: string; projectId: string }>;
}

export default async function ProjectPage({ params }: ProjectPageProps) {
	const { orgId, projectId } = await params;

	try {
		// Fetch project details
		const project = await fetchServerData<Project>(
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

		if (!project || project.organizationId !== orgId) {
			notFound();
		}

		// Fetch repository details if project has one
		let repository: Repository | null = null;
		// TODO: Fix repository endpoint registration in OpenAPI
		// if (project.repositoryId) {
		// 	try {
		// 		repository = await fetchServerData<Repository>(
		// 			"GET",
		// 			"/repositories/{repositoryId}",
		// 			{
		// 				params: {
		// 					path: {
		// 						repositoryId: project.repositoryId,
		// 					},
		// 				},
		// 			},
		// 		);
		// 	} catch (error) {
		// 		console.error("Failed to fetch repository:", error);
		// 	}
		// }

		return (
			<Suspense fallback={<ProjectPageSkeleton />}>
				<ProjectPageClient
					project={project}
					repository={repository}
					orgId={orgId}
				/>
			</Suspense>
		);
	} catch (error) {
		console.error("Failed to fetch project:", error);
		notFound();
	}
}

function ProjectPageSkeleton() {
	return (
		<div className="container mx-auto px-4 py-8">
			<div className="animate-pulse">
				<div className="h-8 bg-gray-200 rounded w-1/3 mb-4" />
				<div className="h-4 bg-gray-200 rounded w-2/3 mb-6" />
				<div className="space-y-4">
					<div className="h-32 bg-gray-200 rounded" />
					<div className="h-32 bg-gray-200 rounded" />
					<div className="h-32 bg-gray-200 rounded" />
				</div>
			</div>
		</div>
	);
}
