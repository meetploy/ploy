import { DashboardLayoutClient } from "@/components/dashboard/dashboard-layout-client";
import { UserProvider } from "@/components/providers/user-provider";
import { SidebarProvider } from "@/lib/components/sidebar";
import { fetchServerData } from "@/lib/server-api";

import type { User } from "@/lib/types";
import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

interface OrgLayoutProps {
	children: ReactNode;
	params: Promise<{ orgId: string }>;
}

export default async function OrgLayout({ children, params }: OrgLayoutProps) {
	const { orgId } = await params;

	const initialUserData = await fetchServerData<
		{ user: User } | undefined | null
	>("GET", "/user/me");

	const initialOrganizationsData = await fetchServerData("GET", "/orgs");

	let initialProjectsData = null;
	if (orgId) {
		try {
			initialProjectsData = await fetchServerData(
				"GET",
				"/orgs/{id}/projects",
				{
					params: {
						path: {
							id: orgId,
						},
					},
				},
			);
		} catch (error) {
			console.warn("Failed to fetch projects for organization:", orgId, error);
		}
	}

	return (
		<UserProvider initialUserData={initialUserData}>
			<SidebarProvider>
				<DashboardLayoutClient
					initialOrganizationsData={initialOrganizationsData}
					initialProjectsData={initialProjectsData}
					selectedOrgId={orgId}
				>
					{children}
				</DashboardLayoutClient>
			</SidebarProvider>
		</UserProvider>
	);
}
