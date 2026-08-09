import { cookies } from "next/headers";
import createFetchClient from "openapi-fetch";

import { getConfig } from "./config-server";

import type { paths } from "./api/v1";

export const SESSION_COOKIE_KEY = "better-auth.session_token";

/**
 * Forwards the browser's session cookie to the API so server components can
 * call the admin endpoints on behalf of the signed-in admin.
 */
export async function createServerApiClient() {
	const config = getConfig();
	const cookieStore = await cookies();

	const sessionCookie = cookieStore.get(SESSION_COOKIE_KEY);
	const secureSessionCookie = cookieStore.get(`__Secure-${SESSION_COOKIE_KEY}`);

	return createFetchClient<paths>({
		baseUrl: config.apiBackendUrl,
		credentials: "include",
		headers: {
			Cookie: secureSessionCookie
				? `__Secure-${SESSION_COOKIE_KEY}=${secureSessionCookie.value}`
				: sessionCookie
					? `${SESSION_COOKIE_KEY}=${sessionCookie.value}`
					: "",
		},
	});
}

/**
 * openapi-fetch rejects on transport errors (API down, DNS failure), which
 * would turn a brief API outage into a 500 for the whole page. Pages render an
 * empty state on `undefined` instead.
 */
export async function tryFetch<T>(
	request: () => Promise<{ data?: T }>,
): Promise<T | undefined> {
	try {
		const { data } = await request();
		return data;
	} catch (error) {
		console.error("Admin API request failed", error);
		return undefined;
	}
}
