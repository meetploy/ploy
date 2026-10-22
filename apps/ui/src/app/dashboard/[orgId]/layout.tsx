import { DashboardLayoutClient } from "@/components/dashboard/dashboard-layout-client";
import { UserProvider } from "@/components/providers/user-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { getUser } from "@/lib/getUser";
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

	const [user, initialOrganizationsData, initialProjectsData] =
		await Promise.all([
			getUser(),
			fetchServerData("GET", "/orgs"),
			fetchServerData("GET", "/orgs/{id}/projects", {
				params: {
					path: {
						id: orgId,
					},
				},
			}),
		]);
	const initialUserData: { user: User } | null = user ? { user } : null;

	return (
		<UserProvider initialUserData={initialUserData}>
			<SidebarProvider>
				<DashboardLayoutClient
					initialOrganizationsData={initialOrganizationsData}
					initialProjectsData={initialProjectsData}
				>
					{children}
				</DashboardLayoutClient>
			</SidebarProvider>
		</UserProvider>
	);
}
