import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { createSession } from "@/lib/auth";
import { config } from "@/lib/config";
import { db, schema } from "@/lib/db";

interface TokenResponse {
	access_token: string;
	token_type: string;
	expires_in: number;
	scope?: string;
}

interface UserinfoResponse {
	sub: string;
	email: string;
	email_verified: boolean;
	name: string | null;
	picture: string | null;
}

export async function GET(request: NextRequest) {
	const searchParams = request.nextUrl.searchParams;
	const code = searchParams.get("code");
	const _state = searchParams.get("state");
	const error = searchParams.get("error");

	if (error) {
		return NextResponse.redirect(
			new URL(`/login?error=${encodeURIComponent(error)}`, config.appUrl),
		);
	}

	if (!code) {
		return NextResponse.redirect(
			new URL("/login?error=missing_code", config.appUrl),
		);
	}

	try {
		const tokenResponse = await fetch(config.ploy.tokenUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				grant_type: "authorization_code",
				code,
				redirect_uri: config.ploy.redirectUri,
				client_id: config.ploy.clientId,
				client_secret: config.ploy.clientSecret,
			}),
		});

		if (!tokenResponse.ok) {
			const errorData = await tokenResponse.json();
			return NextResponse.redirect(
				new URL(
					`/login?error=${encodeURIComponent(errorData.error_description || "token_exchange_failed")}`,
					config.appUrl,
				),
			);
		}

		const tokenData: TokenResponse = await tokenResponse.json();

		const userinfoResponse = await fetch(config.ploy.userinfoUrl, {
			headers: {
				Authorization: `Bearer ${tokenData.access_token}`,
			},
		});

		if (!userinfoResponse.ok) {
			return NextResponse.redirect(
				new URL("/login?error=userinfo_failed", config.appUrl),
			);
		}

		const userinfo: UserinfoResponse = await userinfoResponse.json();

		const existingUser = await db.query.user.findFirst({
			where: (users, { eq }) => eq(users.id, userinfo.sub),
		});

		if (existingUser) {
			await db
				.update(schema.user)
				.set({
					email: userinfo.email,
					name: userinfo.name,
					image: userinfo.picture,
				})
				.where(eq(schema.user.id, userinfo.sub));
		} else {
			await db.insert(schema.user).values({
				id: userinfo.sub,
				email: userinfo.email,
				name: userinfo.name,
				image: userinfo.picture,
			});
		}

		await createSession(
			userinfo.sub,
			tokenData.access_token,
			tokenData.expires_in,
		);

		return NextResponse.redirect(new URL("/dashboard", config.appUrl));
	} catch {
		return NextResponse.redirect(
			new URL("/login?error=callback_failed", config.appUrl),
		);
	}
}
