import { redirect } from "next/navigation";

import { UserProvider } from "@/components/providers/user-provider";
import { fetchServerData } from "@/lib/server-api";

import { OnboardingClient } from "./onboarding-client";

import type { User } from "@/lib/types";

// Force dynamic rendering since this page uses server-side data fetching with cookies
export const dynamic = "force-dynamic";

export default async function OnboardingPage() {
	const initialUserData = await fetchServerData<{ user: User }>(
		"GET",
		"/user/me",
	);

	// Redirect to invite page if user doesn't have an organization
	if (!initialUserData?.user?.hasOrganization) {
		return redirect("/invite");
	}

	return (
		<UserProvider initialUserData={initialUserData}>
			<OnboardingClient />
		</UserProvider>
	);
}
