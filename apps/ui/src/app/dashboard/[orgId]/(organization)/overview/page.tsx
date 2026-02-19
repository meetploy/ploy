"use client";

import {
	AlertCircle,
	Check,
	CheckCircle2,
	Clock,
	FolderOpen,
	Globe,
	Loader2,
	Plus,
	Server,
	X,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

import { NewProjectDialog } from "@/components/dashboard/new-project-dialog";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { GlassContainer, Tag } from "@meetploy/storybook";

import type { Project } from "@/lib/types";

interface OrganizationDomain {
	id: string;
	domain: string;
	verificationStatus: "pending" | "verified" | "failed";
	dnsManagementMode: "ploy_managed" | "third_party";
	nsVerified: boolean;
}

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

	const getDomainStatusTag = (domain: OrganizationDomain) => {
		if (domain.dnsManagementMode === "ploy_managed") {
			if (domain.nsVerified) {
				return (
					<Tag icon={<CheckCircle2 />} variant="success">
						Active
					</Tag>
				);
			}
			return (
				<Tag icon={<Clock />} variant="warning">
					Awaiting NS
				</Tag>
			);
		}
		if (domain.verificationStatus === "verified") {
			return (
				<Tag icon={<CheckCircle2 />} variant="success">
					Active
				</Tag>
			);
		}
		if (domain.verificationStatus === "failed") {
			return (
				<Tag icon={<AlertCircle />} variant="error">
					Failed
				</Tag>
			);
		}
		return (
			<Tag icon={<Clock />} variant="default">
				Pending
			</Tag>
		);
	};

	const getProjectStatusTag = (status: string) => {
		switch (status) {
			case "success":
				return (
					<Tag icon={<Check />} variant="success">
						Success
					</Tag>
				);
			case "failure":
				return (
					<Tag icon={<X />} variant="error">
						Failed
					</Tag>
				);
			case "pending":
			case "syncing":
			case "building":
			case "uploading":
				return (
					<Tag icon={<Loader2 className="animate-spin" />} variant="blue">
						{status.charAt(0).toUpperCase() + status.slice(1)}
					</Tag>
				);
			default:
				return null;
		}
	};

	const handleProjectCreated = (project: Project) => {
		router.push(`/dashboard/${orgId}/${project.id}`);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-8 pt-6">
				{/* Header */}
				<div className="flex flex-col md:flex-row md:items-start md:justify-between gap-6">
					<div>
						<h1 className="text-3xl font-bold tracking-tight mb-2">
							{selectedOrganization?.name || "Organization"} Overview
						</h1>
						<p className="text-muted-foreground">
							View and manage domains and projects in this organization
						</p>
					</div>
				</div>

				{/* Domains Section */}
				<section>
					<div className="flex items-center justify-between mb-4">
						<h2 className="text-xl font-semibold">Domains</h2>
						<Link
							href={`/dashboard/${orgId}/domains`}
							className="text-sm text-muted-foreground hover:text-foreground transition-colors"
						>
							Manage domains
						</Link>
					</div>

					{domains.length === 0 ? (
						<Link href={`/dashboard/${orgId}/domains`} className="block">
							<GlassContainer
								rounded="2xl"
								shadow="md"
								className="p-5 flex items-center gap-4 group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200 border-dashed"
							>
								<div className="w-10 h-10 rounded-lg bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform duration-200">
									<Plus className="w-5 h-5 text-muted-foreground" />
								</div>
								<div>
									<h3 className="text-base font-semibold mb-0.5">
										Add your first domain
									</h3>
									<p className="text-sm text-muted-foreground">
										Set up DNS management for your apex domains
									</p>
								</div>
							</GlassContainer>
						</Link>
					) : (
						<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
							{domains.map((domain) => (
								<Link
									key={domain.id}
									href={`/dashboard/${orgId}/domains`}
									className="block"
								>
									<GlassContainer
										rounded="2xl"
										shadow="md"
										className="p-5 h-full group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200"
									>
										<div className="flex items-start gap-4">
											<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0">
												<Globe className="w-5 h-5 text-muted-foreground" />
											</div>
											<div className="flex-1 min-w-0">
												<h3 className="text-base font-semibold mb-1 truncate">
													{domain.domain}
												</h3>
												<p className="text-xs text-muted-foreground flex items-center gap-1 mb-3">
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
												</p>
												{getDomainStatusTag(domain)}
											</div>
										</div>
									</GlassContainer>
								</Link>
							))}
						</div>
					)}
				</section>

				{/* Projects Section */}
				<section>
					<div className="flex items-center justify-between mb-6">
						<h2 className="text-xl font-semibold">Projects</h2>
					</div>

					<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
						{projects.map((project) => (
							<Link
								key={project.id}
								href={`/dashboard/${orgId}/${project.id}`}
								className="block"
							>
								<GlassContainer
									rounded="2xl"
									shadow="lg"
									className="p-5 flex flex-col h-full min-h-[180px] group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200"
								>
									<div className="flex items-start justify-between mb-6">
										<div className="flex items-start gap-4">
											<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0">
												<FolderOpen className="w-5 h-5 text-muted-foreground" />
											</div>
											<div>
												<h3 className="text-base font-semibold mb-1">
													{project.name}
												</h3>
												<span className="text-xs text-muted-foreground capitalize">
													{project.kind || "Project"}
												</span>
											</div>
										</div>
									</div>

									<div className="mt-auto space-y-3">
										{project.latestDeployment &&
											getProjectStatusTag(project.latestDeployment.status)}
										{project.latestDeployment?.status === "success" &&
											(project.defaultBranchCustomDomain ||
												project.deploymentUrl) && (
												<div
													className="text-sm text-muted-foreground truncate hover:text-foreground transition-colors"
													onClick={(e) => {
														e.stopPropagation();
													}}
												>
													{project.defaultBranchCustomDomain ||
														`${project.deploymentUrl}.${config.customDomain}`}
												</div>
											)}
									</div>
								</GlassContainer>
							</Link>
						))}

						{/* Create New Project Card */}
						<GlassContainer
							rounded="2xl"
							shadow="lg"
							className="p-5 flex flex-col h-full min-h-[180px] group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200 border-dashed"
							onClick={() => {
								setIsNewProjectDialogOpen(true);
							}}
						>
							<div className="flex items-start gap-4">
								<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform duration-200">
									<Plus className="w-5 h-5 text-muted-foreground" />
								</div>
								<div>
									<h3 className="text-base font-semibold mb-1">
										Create New Project
									</h3>
									<p className="text-sm text-muted-foreground">
										Add a new project to this organization
									</p>
								</div>
							</div>
						</GlassContainer>
					</div>
				</section>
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
