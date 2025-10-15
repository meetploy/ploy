"use client";

import { FolderGit2, Plus } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

import { NewProjectDialog } from "@/components/dashboard/new-project-dialog";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import type { Project } from "@/lib/types";

export default function OrganizationOverview() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const params = useParams();
	const router = useRouter();
	const orgId = params.orgId as string;
	const [isNewProjectDialogOpen, setIsNewProjectDialogOpen] = useState(false);

	const { data: projectsData } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: orgId,
				},
			},
		},
		{
			enabled: !!orgId,
		},
	);

	const projects = projectsData?.projects || [];

	const handleProjectCreated = (project: Project) => {
		router.push(`/dashboard/${orgId}/${project.id}`);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">
							{selectedOrganization?.name || "Organization"} Overview
						</h1>
						<p className="text-sm text-muted-foreground mt-1">
							View and manage all projects in this organization
						</p>
					</div>
				</div>

				<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
					{projects.length === 0 ? (
						<Card className="col-span-full">
							<CardHeader>
								<CardTitle>No Projects Yet</CardTitle>
								<CardDescription>
									This organization doesn&apos;t have any projects yet. Create a
									project to get started.
								</CardDescription>
							</CardHeader>
						</Card>
					) : (
						projects.map((project) => (
							<Link
								key={project.id}
								href={`/dashboard/${orgId}/${project.id}`}
								className="block"
							>
								<Card className="h-full transition-all hover:shadow-md hover:border-primary/50">
									<CardHeader>
										<div className="flex items-start justify-between">
											<div className="flex items-center gap-3">
												<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
													<FolderGit2 className="h-5 w-5 text-primary" />
												</div>
												<div>
													<CardTitle className="text-lg">
														{project.name}
													</CardTitle>
													<CardDescription className="text-xs mt-1">
														{project.projectType || "Project"}
													</CardDescription>
												</div>
											</div>
										</div>
									</CardHeader>
									{project.deploymentUrl && (
										<CardContent>
											<p className="text-xs text-muted-foreground truncate">
												{project.deploymentUrl}
											</p>
										</CardContent>
									)}
								</Card>
							</Link>
						))
					)}
					<Card
						className="h-full border-dashed transition-all hover:border-primary hover:bg-accent/50 cursor-pointer"
						onClick={() => setIsNewProjectDialogOpen(true)}
					>
						<CardHeader className="h-full flex flex-col items-center justify-center text-center">
							<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 mb-3">
								<Plus className="h-5 w-5 text-primary" />
							</div>
							<CardTitle className="text-lg">Create New Project</CardTitle>
							<CardDescription className="text-xs mt-1">
								Add a new project to this organization
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>

			<NewProjectDialog
				isOpen={isNewProjectDialogOpen}
				setIsOpen={setIsNewProjectDialogOpen}
				selectedOrganization={selectedOrganization}
				onProjectCreated={handleProjectCreated}
			/>
		</div>
	);
}
