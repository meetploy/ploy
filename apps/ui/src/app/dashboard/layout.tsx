import { redirect } from "next/navigation";

import { getUser } from "@/lib/getUser";

import type { ReactNode } from "react";

// Force dynamic rendering since this layout uses cookies for authentication
export const dynamic = "force-dynamic";

interface DashboardLayoutProps {
	children: ReactNode;
}

export default async function DashboardLayout({
	children,
}: DashboardLayoutProps) {
	const user = await getUser();

	if (!user) {
		return redirect("/login");
	}

	// Redirect to invite page if user doesn't have an organization
	if (!user.hasOrganization) {
		return redirect("/invite");
	}

	// Redirect to onboarding if not completed
	if (!user.onboardingCompleted) {
		return redirect("/onboarding");
	}

	return await children;
}
