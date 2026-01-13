"use client";

import {
	AlertCircle,
	CheckCircle2,
	Circle,
	Clock,
	FolderGit2,
	Globe,
	Loader2,
	Plus,
	Server,
	XCircle,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

import { NewProjectDialog } from "@/components/dashboard/new-project-dialog";
import { Badge } from "@/lib/components/badge";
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

interface OrganizationDomain {
	id: string;
	domain: string;
	verificationStatus: "pending" | "verified" | "failed";
	dnsManagementMode: "ploy_managed" | "third_party";
	nsVerified: boolean;
}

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

	const { data: domainsData } = api.useQuery(
		"get",
		"/orgs/{orgId}/domains",
		{
			params: { path: { orgId } },
		},
		{ enabled: !!orgId },
	);

	const projects = projectsData?.projects || [];
	const domains = (domainsData?.domains || []) as OrganizationDomain[];

	const getDomainStatusBadge = (domain: OrganizationDomain) => {
		if (domain.dnsManagementMode === "ploy_managed") {
			if (domain.nsVerified) {
				return (
					<Badge variant="default" className="gap-1 bg-green-600">
						<CheckCircle2 className="h-3 w-3" />
						Active
					</Badge>
				);
			}
			return (
				<Badge variant="outline" className="gap-1 text-yellow-600">
					<Clock className="h-3 w-3" />
					Awaiting NS
				</Badge>
			);
		}
		if (domain.verificationStatus === "verified") {
			return (
				<Badge variant="default" className="gap-1 bg-green-600">
					<CheckCircle2 className="h-3 w-3" />
					Active
				</Badge>
			);
		}
		if (domain.verificationStatus === "failed") {
			return (
				<Badge variant="destructive" className="gap-1">
					<AlertCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		}
		return (
			<Badge variant="outline" className="gap-1">
				<Clock className="h-3 w-3" />
				Pending
			</Badge>
		);
	};

	const handleProjectCreated = (project: Project) => {
		router.push(`/dashboard/${orgId}/${project.id}`);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-6 pt-6">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">
							{selectedOrganization?.name || "Organization"} Overview
						</h1>
						<p className="text-sm text-muted-foreground mt-1">
							View and manage domains and projects in this organization
						</p>
					</div>
				</div>

				{/* Domains Section */}
				<div className="space-y-3">
					<div className="flex items-center justify-between">
						<h2 className="text-xl font-semibold tracking-tight">Domains</h2>
						<Link href={`/dashboard/${orgId}/domains`}>
							<span className="text-sm text-primary hover:underline">
								Manage domains
							</span>
						</Link>
					</div>
					<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
						{domains.length === 0 ? (
							<Link
								href={`/dashboard/${orgId}/domains`}
								className="block col-span-full"
							>
								<Card className="border-dashed transition-all hover:border-primary hover:bg-accent/50">
									<CardContent className="flex items-center gap-4 py-6">
										<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
											<Plus className="h-5 w-5 text-primary" />
										</div>
										<div>
											<p className="font-medium">Add your first domain</p>
											<p className="text-sm text-muted-foreground">
												Set up DNS management for your apex domains
											</p>
										</div>
									</CardContent>
								</Card>
							</Link>
						) : (
							domains.map((domain) => (
								<Link
									key={domain.id}
									href={`/dashboard/${orgId}/domains`}
									className="block"
								>
									<Card className="h-full transition-all hover:shadow-md hover:border-primary/50">
										<CardHeader className="pb-2">
											<div className="flex items-start justify-between">
												<div className="flex items-center gap-3">
													<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
														<Globe className="h-5 w-5 text-primary" />
													</div>
													<div>
														<CardTitle className="text-lg">
															{domain.domain}
														</CardTitle>
														<CardDescription className="text-xs mt-1 flex items-center gap-1">
															{domain.dnsManagementMode === "ploy_managed" ? (
																<>
																	<Server className="h-3 w-3" />
																	Ploy-managed
																</>
															) : (
																<>
																	<Globe className="h-3 w-3" />
																	Third-party
																</>
															)}
														</CardDescription>
													</div>
												</div>
											</div>
										</CardHeader>
										<CardContent>{getDomainStatusBadge(domain)}</CardContent>
									</Card>
								</Link>
							))
						)}
					</div>
				</div>

				{/* Projects Section */}
				<div className="space-y-3">
					<h2 className="text-xl font-semibold tracking-tight">Projects</h2>
					<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
						{projects.length === 0 ? (
							<Card className="col-span-full">
								<CardHeader>
									<CardTitle>No Projects Yet</CardTitle>
									<CardDescription>
										This organization doesn&apos;t have any projects yet. Create
										a project to get started.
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
																	project.latestDeployment.status ===
																		"syncing" ||
																	project.latestDeployment.status ===
																		"uploading"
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
