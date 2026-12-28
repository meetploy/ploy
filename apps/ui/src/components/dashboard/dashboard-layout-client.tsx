"use client";

import { useParams } from "next/navigation";

import { DashboardSidebar } from "@/components/dashboard/dashboard-sidebar";
import { InactiveOrganizationBanner } from "@/components/dashboard/inactive-organization-banner";
import { MobileHeader } from "@/components/dashboard/mobile-header";
import { TopBar } from "@/components/dashboard/top-bar";
import { EmailVerificationBanner } from "@/components/email-verification-banner";
import { DashboardProvider } from "@/lib/dashboard-context";
import { useDashboardState } from "@/lib/dashboard-state";

import type { ReactNode } from "react";

interface DashboardLayoutClientProps {
	children: ReactNode;
	initialOrganizationsData?: unknown;
	initialProjectsData?: unknown;
}

export function DashboardLayoutClient({
	children,
	initialOrganizationsData,
	initialProjectsData,
}: DashboardLayoutClientProps) {
	const params = useParams();

	const selectedOrgId =
		typeof params.orgId === "string" ? params.orgId : undefined;
	const selectedProjectId =
		typeof params.projectId === "string" ? params.projectId : undefined;

	const {
		organizations,
		projects,
		selectedProject,
		selectedOrganization,
		handleOrganizationSelect,
		handleProjectSelect,
		handleOrganizationCreated,
		handleProjectCreated,
	} = useDashboardState({
		initialOrganizationsData,
		initialProjectsData,
		selectedOrgId,
		selectedProjectId,
	});

	return (
		<DashboardProvider
			selectedOrganization={selectedOrganization}
			selectedProject={selectedProject}
		>
			<div className="flex min-h-screen w-full flex-col pt-14 sm:pt-0">
				<MobileHeader />
				<div className="flex flex-1">
					<DashboardSidebar
						organizations={organizations}
						onSelectOrganization={handleOrganizationSelect}
						onOrganizationCreated={handleOrganizationCreated}
						selectedOrganization={selectedOrganization}
					/>
					<div className="flex flex-1 flex-col justify-center min-w-0">
						<TopBar
							projects={projects}
							selectedProject={selectedProject}
							onSelectProject={handleProjectSelect}
							selectedOrganization={selectedOrganization}
							onProjectCreated={handleProjectCreated}
						/>
						<EmailVerificationBanner />
						<InactiveOrganizationBanner />
						<main className="bg-background w-full flex-1 overflow-y-auto pt-10 pb-4 px-4 md:p-6 lg:p-8 min-w-0">
							{children}
						</main>
					</div>
				</div>
			</div>
		</DashboardProvider>
	);
}
