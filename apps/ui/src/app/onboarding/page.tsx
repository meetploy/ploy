import { redirect } from "next/navigation";

import { UserProvider } from "@/components/providers/user-provider";
import { getSafeCallbackUrl } from "@/lib/safe-callback-url";
import { fetchServerData } from "@/lib/server-api";

import { OnboardingClient } from "./onboarding-client";

import type { User } from "@/lib/types";

// Force dynamic rendering since this page uses server-side data fetching with cookies
export const dynamic = "force-dynamic";

interface OnboardingPageProps {
	searchParams: Promise<{ callbackUrl?: string }>;
}

export default async function OnboardingPage({
	searchParams,
}: OnboardingPageProps) {
	const callbackUrl = getSafeCallbackUrl((await searchParams).callbackUrl);
	const userData = await fetchServerData<{ user: User }>("GET", "/user/me");

	if (!userData?.user) {
		return redirect(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
	}

	// Accounts from before sign-ups opened may still have no organization
	if (!userData.user.hasOrganization) {
		await fetchServerData("POST", "/user/me/organization");
	}
	const initialUserData = {
		user: { ...userData.user, hasOrganization: true },
	};

	return (
		<UserProvider initialUserData={initialUserData}>
			<OnboardingClient callbackUrl={callbackUrl} />
		</UserProvider>
	);
}
