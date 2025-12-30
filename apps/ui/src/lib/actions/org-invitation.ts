"use server";

import { cookies } from "next/headers";

const COOKIE_NAME = "ploy_org_invitation";

/**
 * Server Action to set the organization invitation token in cookies
 */
export async function setOrgInvitationCookie(token: string): Promise<void> {
	const cookieStore = await cookies();
	cookieStore.set(COOKIE_NAME, token, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		maxAge: 60 * 60, // 1 hour
		path: "/",
	});
}

/**
 * Server Action to clear the organization invitation cookie
 */
export async function clearOrgInvitationCookie(): Promise<void> {
	const cookieStore = await cookies();
	cookieStore.delete(COOKIE_NAME);
}
