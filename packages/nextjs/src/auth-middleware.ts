/**
 * Route protection for Next.js middleware (`middleware.ts`, or `proxy.ts` on
 * Next.js 16).
 *
 * Middleware only checks that a session cookie is present and redirects to
 * sign-in otherwise. It does not validate the session: the signing secret
 * never leaves Ploy. Verify the user in the page or route with
 * `currentUser()` or `protect()` from `@meetploy/nextjs/auth`.
 *
 * When a session is due for a refresh, middleware calls `/_ploy/auth/me` once
 * and passes the extended session cookie on to the browser, so active users
 * stay signed in without a client-side call.
 *
 * @example
 * ```typescript
 * // middleware.ts
 * import { authMiddleware } from "@meetploy/nextjs/auth-middleware";
 *
 * export default authMiddleware({ protectedRoutes: ["/dashboard", /^\/settings/] });
 *
 * export const config = { matcher: ["/((?!_next|_ploy|.*\\..*).*)"] };
 * ```
 *
 * @packageDocumentation
 */

import { NextResponse } from "next/server";

import type { NextRequest } from "next/server";

export type RoutePattern = string | RegExp;

export interface AuthMiddlewareOptions {
	/**
	 * Paths that require a session. A string matches the path and everything
	 * below it (`"/dashboard"` matches `/dashboard/settings`); a RegExp is
	 * tested against the pathname.
	 */
	protectedRoutes: RoutePattern[] | ((request: NextRequest) => boolean);
	/** Sign-in page. Defaults to the hosted `/_ploy/auth/sign-in`. */
	signInUrl?: string;
	/**
	 * Pass on the extended session cookie when a session is due for a refresh,
	 * so users who stay active stay signed in. Defaults to `true`.
	 */
	refreshSession?: boolean;
}

/** Build a pathname matcher from string prefixes and regular expressions. */
export function createRouteMatcher(
	patterns: RoutePattern[],
): (pathname: string) => boolean {
	return (pathname) =>
		patterns.some((pattern) =>
			typeof pattern === "string"
				? pathname === pattern ||
					pathname.startsWith(pattern.endsWith("/") ? pattern : `${pattern}/`)
				: pattern.test(pathname),
		);
}

const SESSION_COOKIE = "ploy_session";
const SESSION_FRESH_COOKIE = "ploy_session_fresh";
const REFRESH_TIMEOUT_MS = 3000;

/**
 * Ask Ploy Auth for the session's refreshed cookies. Failures are ignored:
 * the session stays valid until its current expiry.
 */
async function refreshedCookies(
	request: NextRequest,
	authUrl: string,
): Promise<string[]> {
	try {
		const response = await fetch(new URL(`${authUrl}/me`, request.url), {
			headers: { cookie: request.headers.get("cookie") ?? "" },
			signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
		});
		return response.headers.getSetCookie();
	} catch {
		return [];
	}
}

export function authMiddleware(
	options: AuthMiddlewareOptions,
): (request: NextRequest) => Promise<NextResponse> {
	const isProtected =
		typeof options.protectedRoutes === "function"
			? options.protectedRoutes
			: (
					(match) => (request: NextRequest) =>
						match(request.nextUrl.pathname)
				)(createRouteMatcher(options.protectedRoutes));
	const authUrl = process.env.NEXT_PUBLIC_PLOY_AUTH_URL ?? "/_ploy/auth";
	const signIn = options.signInUrl ?? `${authUrl}/sign-in`;

	return async (request) => {
		const hasSession = request.cookies.has(SESSION_COOKIE);
		const cookieNames = (request.headers.get("cookie") ?? "")
			.split(";")
			.map((pair) => pair.trim().split("=", 1)[0])
			.filter(
				(name) => name === SESSION_COOKIE || name === SESSION_FRESH_COOKIE,
			);
		const ambiguousCookies = new Set(cookieNames).size !== cookieNames.length;
		if (
			!isProtected(request) ||
			hasSession ||
			request.headers.get("authorization")?.startsWith("Bearer ")
		) {
			const response = NextResponse.next();
			if (
				hasSession &&
				options.refreshSession !== false &&
				(!request.cookies.has(SESSION_FRESH_COOKIE) || ambiguousCookies)
			) {
				for (const cookie of await refreshedCookies(request, authUrl)) {
					response.headers.append("set-cookie", cookie);
				}
			}
			return response;
		}
		const target = new URL(signIn, request.url);
		const returnTo = `${request.nextUrl.pathname}${request.nextUrl.search}`;
		// Sign-in hosted on another subdomain must send the user back here.
		target.searchParams.set(
			"redirectTo",
			target.origin === request.nextUrl.origin
				? returnTo
				: new URL(returnTo, request.nextUrl.origin).href,
		);
		return NextResponse.redirect(target);
	};
}
