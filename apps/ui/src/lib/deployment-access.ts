/** Host of the deployment a visitor came from, for display only. */
export function displayHost(origin: string | null): string | null {
	if (!origin) {
		return null;
	}
	try {
		return new URL(origin).host || null;
	} catch {
		return null;
	}
}

/**
 * Whether signing in leads back to a private deployment, and to which one. The
 * login page explains then why a preview link ended up there.
 */
export function getPrivateDeployment(
	callbackUrl: string,
): { host: string | null } | null {
	const [path, query] = callbackUrl.split("?", 2);
	if (path !== "/deployment-access") {
		return null;
	}
	return { host: displayHost(new URLSearchParams(query).get("origin")) };
}
