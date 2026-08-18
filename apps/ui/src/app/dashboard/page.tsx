import { redirect } from "next/navigation";

import { fetchServerData } from "@/lib/server-api";

import type { User } from "@/lib/types";

// Force dynamic rendering since this page uses cookies for authentication
export const dynamic = "force-dynamic";

export default async function DashboardPage() {
	const [initialUserData, initialOrganizationsData] = await Promise.all([
		fetchServerData<{ user: User } | undefined | null>("GET", "/user/me"),
		fetchServerData("GET", "/orgs"),
	]);

	// Redirect to login if not authenticated
	if (!initialUserData?.user) {
		redirect("/login");
	}

	// Check if organizations data is null (API error)
	if (!initialOrganizationsData) {
		// Show error page or redirect to onboarding
		redirect("/onboarding");
	}

	// Determine default organization for redirect
	if (
		initialOrganizationsData &&
		typeof initialOrganizationsData === "object"
	) {
		const data = initialOrganizationsData as {
			organizations?: Array<{ id: string; name: string }>;
		};

		if (data.organizations && data.organizations.length > 0) {
			const defaultOrgId = data.organizations[0].id;

			// Redirect to organization overview page
			redirect(`/dashboard/${defaultOrgId}`);
		}
	}

	// If no organizations found, redirect to onboarding
	redirect("/onboarding");
}
