import PostHogClient from "@/app/posthog";
import { fetchServerData } from "@/lib/server-api";

import type { User } from "@/lib/types";

export async function getUser(): Promise<User | null> {
	const posthog = PostHogClient();
	const response = await fetchServerData<{ user: User }>("GET", "/user/me");

	if (!response) {
		return null;
	}

	const user = response.user;

	if (posthog) {
		posthog.identify({
			distinctId: user.id,
			properties: {
				email: user.email,
				name: user.name,
			},
		});
	}

	return user;
}
