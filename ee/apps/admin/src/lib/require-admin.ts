import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { getConfig } from "./config-server";
import { SESSION_COOKIE_KEY } from "./server-api";

interface MeResponse {
	user: {
		id: string;
		email: string;
		name: string | null;
		isAdmin: boolean;
	};
}

export type AdminUser = MeResponse["user"];

/**
 * Resolves the signed-in user and sends anyone who is not an instance admin
 * back to the sign-in page. The API enforces the same check on every admin
 * endpoint — this only keeps the UI from rendering an empty shell.
 */
export async function requireAdmin(returnUrl = "/"): Promise<AdminUser> {
	const config = getConfig();
	const cookieStore = await cookies();

	const sessionCookie = cookieStore.get(SESSION_COOKIE_KEY);
	const secureSessionCookie = cookieStore.get(`__Secure-${SESSION_COOKIE_KEY}`);

	const cookieHeader = secureSessionCookie
		? `__Secure-${SESSION_COOKIE_KEY}=${secureSessionCookie.value}`
		: sessionCookie
			? `${SESSION_COOKIE_KEY}=${sessionCookie.value}`
			: "";

	if (!cookieHeader) {
		redirect(`/login?returnUrl=${encodeURIComponent(returnUrl)}`);
	}

	// Kept outside the redirect calls below: redirect() signals by throwing, so
	// only the network call itself may be caught here.
	const response = await fetch(`${config.apiBackendUrl}/user/me`, {
		method: "GET",
		headers: { Cookie: cookieHeader },
		cache: "no-store",
	}).catch((error: unknown) => {
		console.error("Admin session check failed", error);
		return null;
	});

	if (!response?.ok) {
		redirect(`/login?returnUrl=${encodeURIComponent(returnUrl)}`);
	}

	const { user } = (await response.json()) as MeResponse;

	if (!user.isAdmin) {
		redirect("/forbidden");
	}

	return user;
}
