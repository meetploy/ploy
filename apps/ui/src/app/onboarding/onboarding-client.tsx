"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";
import { useUser } from "@/hooks/useUser";
import { DashboardProvider } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

export function OnboardingClient({ callbackUrl }: { callbackUrl: string }) {
	const router = useRouter();
	const { user } = useUser();
	const api = useApi();

	useEffect(() => {
		if (!user) {
			router.push(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
		}
	}, [callbackUrl, user, router]);

	// Fetch organizations for the context
	const { data: organizationsData, isLoading: isLoadingOrganizations } =
		api.useQuery("get", "/orgs", {});
	const organizations = organizationsData?.organizations || [];
	const selectedOrganization = organizations[0] || null;

	if (!user) {
		return null;
	}

	// Show loading while organizations are being fetched
	if (isLoadingOrganizations) {
		return (
			<div className="container mx-auto max-w-3xl py-10">
				<div className="flex items-center justify-center">
					<div className="text-center">
						<div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900 mx-auto" />
						<p className="mt-2 text-sm text-muted-foreground">Loading...</p>
					</div>
				</div>
			</div>
		);
	}

	return (
		<DashboardProvider
			selectedOrganization={selectedOrganization}
			selectedProject={null}
		>
			<OnboardingWizard callbackUrl={callbackUrl} />
		</DashboardProvider>
	);
}
