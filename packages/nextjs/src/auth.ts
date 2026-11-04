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
	const cookie = (await cookies()).get(SESSION_COOKIE)?.value;
	if (cookie) {
		return cookie;
	}
	const authorization = (await headers()).get("authorization");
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
	return token ? await ployAuth().getProviderToken(token, provider) : null;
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
	const target = options.signInUrl
		? options.returnTo
			? `${options.signInUrl}${options.signInUrl.includes("?") ? "&" : "?"}redirectTo=${encodeURIComponent(options.returnTo)}`
			: options.signInUrl
		: signInUrl(options.returnTo);
	redirect(target);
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
