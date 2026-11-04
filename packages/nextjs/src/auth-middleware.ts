/**
 * Route protection for Next.js middleware (`middleware.ts`, or `proxy.ts` on
 * Next.js 16).
 *
 * Middleware only checks that a session cookie is present and redirects to
 * sign-in otherwise. It does not validate the session: the signing secret
 * never leaves Ploy. Verify the user in the page or route with
 * `currentUser()` or `protect()` from `@meetploy/nextjs/auth`.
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

export function authMiddleware(
	options: AuthMiddlewareOptions,
): (request: NextRequest) => NextResponse {
	const isProtected =
		typeof options.protectedRoutes === "function"
			? options.protectedRoutes
			: (
					(match) => (request: NextRequest) =>
						match(request.nextUrl.pathname)
				)(createRouteMatcher(options.protectedRoutes));
	const signIn =
		options.signInUrl ??
		`${process.env.NEXT_PUBLIC_PLOY_AUTH_URL ?? "/_ploy/auth"}/sign-in`;

	return (request) => {
		if (
			!isProtected(request) ||
			request.cookies.has("ploy_session") ||
			request.headers.get("authorization")?.startsWith("Bearer ")
		) {
			return NextResponse.next();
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
