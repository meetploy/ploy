"use client";

import {
	CheckCircle2,
	Circle,
	FolderGit2,
	Loader2,
	Plus,
	XCircle,
} from "lucide-react";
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
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import type { Project } from "@/lib/types";

const getStatusIcon = (
	status: string,
): { Icon: React.ComponentType<{ className?: string }>; color: string } => {
	switch (status) {
		case "success":
			return { Icon: CheckCircle2, color: "text-green-500" };
		case "failure":
			return { Icon: XCircle, color: "text-red-500" };
		case "pending":
		case "syncing":
		case "building":
		case "uploading":
			return { Icon: Loader2, color: "text-blue-500" };
		default:
			return { Icon: Circle, color: "text-gray-500" };
	}
};

export default function OrganizationOverview() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const params = useParams();
	const config = useAppConfig();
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
			refetchInterval: 5000,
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
														{project.kind || "Project"}
													</CardDescription>
												</div>
											</div>
										</div>
									</CardHeader>
									<CardContent className="space-y-2">
										{project.latestDeployment && (
											<div className="flex items-center gap-2">
												{(() => {
													const { Icon, color } = getStatusIcon(
														project.latestDeployment.status,
													);
													return (
														<Icon
															className={`h-4 w-4 ${color} ${
																project.latestDeployment.status ===
																	"building" ||
																project.latestDeployment.status === "syncing" ||
																project.latestDeployment.status === "uploading"
																	? "animate-spin"
																	: ""
															}`}
														/>
													);
												})()}
												<span className="text-xs text-muted-foreground capitalize">
													{project.latestDeployment.status}
												</span>
											</div>
										)}
										{project.latestDeployment?.status === "success" &&
											(project.defaultBranchCustomDomain ||
												project.deploymentUrl) && (
												<a
													href={
														project.defaultBranchCustomDomain
															? `https://${project.defaultBranchCustomDomain}`
															: `https://${project.deploymentUrl}.${config.customDomain}`
													}
													target="_blank"
													rel="noopener noreferrer"
													className="text-xs text-primary hover:underline truncate block"
													onClick={(e) => e.stopPropagation()}
												>
													{project.defaultBranchCustomDomain ||
														`${project.deploymentUrl}.${config.customDomain}`}
												</a>
											)}
									</CardContent>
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
