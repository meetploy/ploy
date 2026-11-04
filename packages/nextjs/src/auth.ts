/**
 * Server-side Ploy Auth helpers for the Next.js App Router: Server
 * Components, Route Handlers and Server Actions.
 *
 * @example
 * ```typescript
 * import { currentUser } from "@meetploy/nextjs/auth";
 *
 * export default async function Page() {
 *   const user = await currentUser();
 *   return <p>{user ? `Hi ${user.email}` : "Not signed in"}</p>;
 * }
 * ```
 *
 * @packageDocumentation
 */

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { getPloyContext } from "./context.js";

import type {
	PloyAuth,
	PloyAuthProvider,
	PloyProviderToken,
	PloyUser,
} from "@meetploy/types";
import type { ReactNode } from "react";

export type {
	PloyAuthProvider,
	PloyProviderToken,
	PloyUser,
} from "@meetploy/types";

export const SESSION_COOKIE = "ploy_session";

/** Base URL of the Ploy Auth endpoints and hosted pages. */
export function authBaseUrl(): string {
	return process.env.NEXT_PUBLIC_PLOY_AUTH_URL ?? "/_ploy/auth";
}

/**
 * URL of the hosted sign-in page, returning to `returnTo` afterwards.
 */
export function signInUrl(returnTo?: string): string {
	const url = `${authBaseUrl()}/sign-in`;
	return returnTo ? `${url}?redirectTo=${encodeURIComponent(returnTo)}` : url;
}

/**
 * The session token from the `ploy_session` cookie, or from an
 * `Authorization: Bearer` header for API clients.
 */
export async function getSessionToken(): Promise<string | null> {
	const list = await headers();
	const prefix = `${SESSION_COOKIE}=`;
	const candidates = (list.get("cookie") ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.startsWith(prefix))
		.map((part) => part.slice(prefix.length));
	if (candidates.length > 1) {
		for (const token of candidates) {
			// This claim is only a selection hint; the binding must verify the token.
			if (hasSharedDomainClaim(token) && (await loadUser(token))) {
				return token;
			}
		}
	}
	const cookie = (await cookies()).get(SESSION_COOKIE)?.value;
	if (cookie) {
		return cookie;
	}
	const authorization = list.get("authorization");
	return authorization?.startsWith("Bearer ")
		? authorization.slice(7) || null
		: null;
}

function ployAuth(): PloyAuth {
	const binding = getPloyContext().env.PLOY_AUTH as PloyAuth | undefined;
	if (!binding) {
		throw new Error(
			"Ploy Auth is not configured. Add `auth: { binding: AUTH_DB }` to ploy.yaml.",
		);
	}
	return binding;
}

const loadUser = cache(async (token: string): Promise<PloyUser | null> => {
	return await ployAuth().getUser(token);
});

/**
 * The signed-in user, or `null`. The session is checked against the database,
 * so signed-out and revoked sessions return `null`. Deduplicated per request.
 */
export async function currentUser(): Promise<PloyUser | null> {
	const token = await getSessionToken();
	return token ? await loadUser(token) : null;
}

export interface AuthState {
	userId: string | null;
	user: PloyUser | null;
	/** The verified session token, for forwarding to your own services. */
	token: string | null;
}

/** The current session: user, user ID and token, all `null` when signed out. */
export async function auth(): Promise<AuthState> {
	const token = await getSessionToken();
	const user = token ? await loadUser(token) : null;
	return user
		? { userId: user.id, user, token }
		: { userId: null, user: null, token: null };
}

/**
 * The signed-in user's access token for a social provider, for calling the
 * provider's API from server code, e.g. the GitHub API with the `repo` scope
 * configured in the dashboard. `null` when signed out, when the user has not
 * signed in with the provider, or must sign in with it again.
 */
export async function getProviderToken(
	provider: PloyAuthProvider,
): Promise<PloyProviderToken | null> {
	const token = await getSessionToken();
	if (!token || !(await loadUser(token))) {
		return null;
	}
	return await ployAuth().getProviderToken(token, provider);
}

export interface ProtectOptions {
	/** Path to return to after sign-in, e.g. the current page. */
	returnTo?: string;
	/** Override the sign-in page. Defaults to the hosted `/_ploy/auth/sign-in`. */
	signInUrl?: string;
}

/**
 * The signed-in user. Redirects to the sign-in page when there is none, so
 * code after `await protect()` only runs for signed-in users.
 */
export async function protect(options: ProtectOptions = {}): Promise<PloyUser> {
	const user = await currentUser();
	if (user) {
		return user;
	}
	const signIn = options.signInUrl ?? signInUrl();
	const target = options.returnTo
		? `${signIn}${signIn.includes("?") ? "&" : "?"}redirectTo=${encodeURIComponent(await absoluteReturnTo(options.returnTo, signIn))}`
		: signIn;
	redirect(target);
}

/**
 * A relative `returnTo` made absolute when sign-in is hosted on another
 * origin (e.g. auth.example.com sharing the session with app.example.com),
 * so the user lands back on this app rather than on the auth host.
 */
async function absoluteReturnTo(
	returnTo: string,
	signIn: string,
): Promise<string> {
	if (!/^https?:\/\//i.test(signIn) || !returnTo.startsWith("/")) {
		return returnTo;
	}
	const list = await headers();
	const host = (list.get("x-forwarded-host") ?? list.get("host"))
		?.split(",")[0]
		?.trim();
	if (!host) {
		return returnTo;
	}
	const proto = list.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? "https";
	const origin = `${proto}://${host}`;
	return new URL(signIn).origin === origin
		? returnTo
		: new URL(returnTo, origin).href;
}

/** Server Component that renders its children only for signed-in users. */
export async function SignedIn({
	children,
}: {
	children: ReactNode;
}): Promise<ReactNode> {
	return (await currentUser()) ? await children : null;
}

/** Server Component that renders its children only when signed out. */
export async function SignedOut({
	children,
}: {
	children: ReactNode;
}): Promise<ReactNode> {
	return (await currentUser()) ? null : await children;
}
function hasSharedDomainClaim(token: string): boolean {
	try {
		const part = token.split(".")[1];
		if (!part) {
			return false;
		}
		const payload: unknown = JSON.parse(
			atob(part.replace(/-/g, "+").replace(/_/g, "/")),
		);
		return (
			typeof payload === "object" &&
			payload !== null &&
			"cookieDomain" in payload &&
			typeof payload.cookieDomain === "string" &&
			payload.cookieDomain.length > 0
		);
	} catch {
		return false;
	}
}
