import { redirect } from "next/navigation";

import { getUser } from "@/lib/getUser";

import type { User } from "@/lib/types";

/**
 * Server guard for authenticated app pages: signed-out users go to login, and
 * accounts that have not finished onboarding (including paying or redeeming
 * an invite code) are kept on onboarding.
 */
export async function requireActiveUser(): Promise<User> {
	const user = await getUser();

	if (!user) {
		return redirect("/login");
	}

	if (
		!user.hasOrganization ||
		!user.onboardingCompleted ||
		user.paymentMethodRequired
	) {
		return redirect("/onboarding");
	}

	return user;
}
