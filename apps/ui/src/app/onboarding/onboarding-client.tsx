"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";
import { useUser } from "@/hooks/useUser";
import { DashboardProvider } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

export function OnboardingClient() {
	const router = useRouter();
	const { user } = useUser();
	const api = useApi();

	useEffect(() => {
		if (!user) {
			router.push("/login");
		}
	}, [user, router]);

	// Fetch organizations for the context
	const { data: organizationsData } = api.useQuery("get", "/orgs", {});
	const organizations = organizationsData?.organizations || [];
	const selectedOrganization = organizations[0] || null;

	if (!user) {
		return null;
	}

	return (
		<DashboardProvider
			selectedOrganization={selectedOrganization}
			selectedProject={null}
		>
			<OnboardingWizard />
		</DashboardProvider>
	);
}
