import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { db } from "@/lib/db";
import { exchangeCodeForToken } from "@/lib/ploy-auth";
import { userSession } from "@/lib/schema";

import type { NextRequest } from "next/server";

export async function GET(request: NextRequest) {
	const code = request.nextUrl.searchParams.get("code");
	const state = request.nextUrl.searchParams.get("state");
	const error = request.nextUrl.searchParams.get("error");

	const baseUrl = request.nextUrl.origin;

	// Handle errors from Ploy
	if (error) {
		return NextResponse.redirect(
			new URL(`/?error=${encodeURIComponent(error)}`, baseUrl),
		);
	}

	// Validate required params
	if (!code) {
		return NextResponse.redirect(new URL("/?error=no_code", baseUrl));
	}

	if (!state) {
		return NextResponse.redirect(new URL("/?error=no_state", baseUrl));
	}

	try {
		// Exchange code for session token
		const { session_token, user, expires_in } =
			await exchangeCodeForToken(code);

		// Generate session ID
		const sessionId = crypto.randomUUID();

		// Calculate expiration
		const expiresAt = new Date(Date.now() + expires_in * 1000);

		// Store session in database
		await db.insert(userSession).values({
			id: sessionId,
			ployUserId: user.id,
			ploySessionToken: session_token,
			email: user.email,
			name: user.name,
			expiresAt,
		});

		// Set session cookie
		const cookieStore = await cookies();
		cookieStore.set("session_id", sessionId, {
			httpOnly: true,
			secure: process.env.NODE_ENV === "production",
			sameSite: "lax",
			maxAge: expires_in,
			path: "/",
		});

		// Redirect to dashboard
		return NextResponse.redirect(new URL("/dashboard", baseUrl));
	} catch (_error) {
		// Auth callback failed - redirect to home with error
		return NextResponse.redirect(new URL("/?error=auth_failed", baseUrl));
	}
}
