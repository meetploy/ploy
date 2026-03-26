import { PostHog } from "posthog-node";

function createPostHogClient(): PostHog | null {
	const key = process.env.POSTHOG_KEY;
	const host = process.env.POSTHOG_HOST;
	if (!key || !host) {
		return null;
	}
	try {
		return new PostHog(key, { host });
	} catch {
		return null;
	}
}

export const posthog = createPostHogClient();
