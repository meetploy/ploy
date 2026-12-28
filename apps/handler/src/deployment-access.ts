/**
 * Deployment protection: a protected host only serves visitors who signed in
 * with a Ploy account in the project's organization.
 *
 * A visitor without an access session is sent to the dashboard, which checks
 * the membership and returns them to `/_ploy/access/callback` with a
 * single-use code. The callback trades it for a session kept in a host-only
 * cookie. Every later request presents that cookie, which the internal service
 * checks (session, host, project and membership) at most once a minute per
 * session.
 *
 * Trusted internal traffic (service bindings, crons, queues, workflows) never
 * comes through here: it does not arrive over the public edge.
 */

export const DEPLOYMENT_ACCESS_PREFIX = "/_ploy/access/";
const CALLBACK_PATH = `${DEPLOYMENT_ACCESS_PREFIX}callback`;
const SIGN_OUT_PATH = `${DEPLOYMENT_ACCESS_PREFIX}sign-out`;

/**
 * Who signed in, for the deployment's own code. Set only after the session
 * checks out, and removed from every other request, so a client or a calling
 * worker can never supply them.
 */
export const ACCESS_USER_ID_HEADER = "Ploy-Access-User-Id";
export const ACCESS_USER_EMAIL_HEADER = "Ploy-Access-User-Email";

const VERIFIED_TTL_MS = 60_000;
const REJECTED_TTL_MS = 10_000;

interface Fetcher {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface MemoryCache {
	read: <T>(
		key: string,
		factory: (key: string) => Promise<{ value: T; expiration: number }>,
	) => Promise<T>;
}

export interface DeploymentAccessContext {
	internal: Fetcher;
	memoryCache: MemoryCache;
	projectId: string;
	/** Request host without a port. */
	host: string;
	/** Scheme and host the visitor used, e.g. `https://app.example.com`. */
	publicOrigin: string;
	signInUrl: string;
}

interface AccessUser {
	id: string;
	email: string;
}

export type DeploymentAccessResult =
	| { response: Response }
	| { request: Request; user: AccessUser };

export function accessCookieName(publicOrigin: string): string {
	// `__Host-` pins the cookie to this exact host over HTTPS; plain-HTTP local
	// stacks cannot set it.
	return publicOrigin.startsWith("https:")
		? "__Host-ploy-access"
		: "ploy-access";
}

export function stripAccessIdentity(request: Request): Request {
	if (
		!request.headers.has(ACCESS_USER_ID_HEADER) &&
		!request.headers.has(ACCESS_USER_EMAIL_HEADER)
	) {
		return request;
	}
	const headers = new Headers(request.headers);
	headers.delete(ACCESS_USER_ID_HEADER);
	headers.delete(ACCESS_USER_EMAIL_HEADER);
	return new Request(request, { headers });
}

function readCookies(header: string | null): Map<string, string> {
	const cookies = new Map<string, string>();
	for (const part of (header ?? "").split(";")) {
		const index = part.indexOf("=");
		if (index > 0) {
			cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
		}
	}
	return cookies;
}

function withoutCookie(header: string | null, name: string): string {
	return (header ?? "")
		.split(";")
		.filter((part) => part.split("=")[0]?.trim() !== name)
		.map((part) => part.trim())
		.filter(Boolean)
		.join("; ");
}

/** A same-origin path to return to; anything else falls back to `/`. */
export function safeReturnPath(value: string | null): string {
	if (
		!value?.startsWith("/") ||
		value.startsWith("//") ||
		value.includes("\\") ||
		Array.from(value).some((char) => {
			const code = char.charCodeAt(0);
			return code <= 31 || code === 127;
		})
	) {
		return "/";
	}
	return value;
}

export function signInRedirectUrl(
	context: Pick<
		DeploymentAccessContext,
		"signInUrl" | "projectId" | "publicOrigin"
	>,
	returnPath: string,
): string {
	const url = new URL(context.signInUrl);
	url.searchParams.set("project", context.projectId);
	url.searchParams.set("origin", context.publicOrigin);
	url.searchParams.set("path", returnPath);
	return url.toString();
}

const noStore = {
	"Cache-Control": "no-store",
	"X-Robots-Tag": "noindex",
};

function htmlPage(status: number, title: string, body: string): Response {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#ededed}main{max-width:28rem;padding:2rem;text-align:center}a{color:#a1a1ff}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`,
		{
			status,
			headers: { ...noStore, "Content-Type": "text/html; charset=utf-8" },
		},
	);
}

function isNavigation(request: Request): boolean {
	return (
		(request.method === "GET" || request.method === "HEAD") &&
		(request.headers.get("Accept")?.includes("text/html") ?? false)
	);
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

async function postInternal(
	context: DeploymentAccessContext,
	path: string,
	body: Record<string, string>,
): Promise<Response> {
	return await context.internal.fetch(
		`http://internal/deployment-access/${path}`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(5_000),
		},
	);
}

class AccessServiceError extends Error {
	public constructor(status: number) {
		super(`Deployment access service answered ${String(status)}`);
		this.name = "PloyServiceUnavailableError";
	}
}

async function verifySession(
	context: DeploymentAccessContext,
	token: string,
): Promise<AccessUser | null> {
	const key = `deployment-access:${context.projectId}:${context.host}:${await sha256(token)}`;
	return await context.memoryCache.read<AccessUser | null>(key, async () => {
		const response = await postInternal(context, "verify", {
			token,
			projectId: context.projectId,
			host: context.host,
		});
		if (response.status >= 500) {
			throw new AccessServiceError(response.status);
		}
		const user = response.ok
			? ((await response.json()) as { user: AccessUser }).user
			: null;
		return {
			value: user,
			expiration: Date.now() + (user ? VERIFIED_TTL_MS : REJECTED_TTL_MS),
		};
	});
}

function setCookie(
	name: string,
	value: string,
	maxAgeSeconds: number,
	secure: boolean,
): string {
	return [
		`${name}=${value}`,
		"Path=/",
		`Max-Age=${String(maxAgeSeconds)}`,
		"HttpOnly",
		"SameSite=Lax",
		...(secure ? ["Secure"] : []),
	].join("; ");
}

async function handleCallback(
	request: Request,
	context: DeploymentAccessContext,
	cookieName: string,
	secure: boolean,
): Promise<Response> {
	const url = new URL(request.url);
	const code = url.searchParams.get("code");
	const returnPath = safeReturnPath(url.searchParams.get("path"));
	const retry = `<p><a href="${signInRedirectUrl(context, returnPath).replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">Sign in again</a></p>`;
	if (!code) {
		return htmlPage(400, "Sign-in link is incomplete", retry);
	}
	const response = await postInternal(context, "exchange", {
		code,
		projectId: context.projectId,
		host: context.host,
	});
	if (response.status >= 500) {
		throw new AccessServiceError(response.status);
	}
	if (!response.ok) {
		await response.body?.cancel();
		return htmlPage(
			403,
			"Sign-in link expired",
			`<p>This sign-in link was already used or has expired.</p>${retry}`,
		);
	}
	const session = (await response.json()) as {
		token: string;
		maxAgeSeconds: number;
	};
	return new Response(null, {
		status: 302,
		headers: {
			...noStore,
			Location: returnPath,
			"Set-Cookie": setCookie(
				cookieName,
				session.token,
				session.maxAgeSeconds,
				secure,
			),
		},
	});
}

async function handleSignOut(
	request: Request,
	context: DeploymentAccessContext,
	cookieName: string,
	secure: boolean,
): Promise<Response> {
	const token = readCookies(request.headers.get("Cookie")).get(cookieName);
	if (token) {
		const response = await postInternal(context, "revoke", { token });
		await response.body?.cancel();
	}
	const page = htmlPage(
		200,
		"Signed out",
		`<p>You have signed out of this deployment.</p>`,
	);
	page.headers.set("Set-Cookie", setCookie(cookieName, "", 0, secure));
	return page;
}

/**
 * Answers for the visitor when they have no access, or returns the request to
 * serve: without the access cookie, and with the signed-in user's headers.
 */
export async function enforceDeploymentAccess(
	request: Request,
	context: DeploymentAccessContext,
): Promise<DeploymentAccessResult> {
	const url = new URL(request.url);
	const cookieName = accessCookieName(context.publicOrigin);
	const secure = context.publicOrigin.startsWith("https:");

	if (url.pathname === CALLBACK_PATH) {
		return {
			response: await handleCallback(request, context, cookieName, secure),
		};
	}
	if (url.pathname === SIGN_OUT_PATH) {
		return {
			response: await handleSignOut(request, context, cookieName, secure),
		};
	}

	const cookieHeader = request.headers.get("Cookie");
	const token = readCookies(cookieHeader).get(cookieName);
	const user =
		token && /^[A-Za-z0-9_-]{16,128}$/.test(token)
			? await verifySession(context, token)
			: null;

	if (user) {
		const headers = new Headers(request.headers);
		const remaining = withoutCookie(cookieHeader, cookieName);
		if (remaining) {
			headers.set("Cookie", remaining);
		} else {
			headers.delete("Cookie");
		}
		headers.set(ACCESS_USER_ID_HEADER, user.id);
		headers.set(ACCESS_USER_EMAIL_HEADER, user.email);
		return { request: new Request(request, { headers }), user };
	}

	if (isNavigation(request)) {
		return {
			response: new Response(null, {
				status: 302,
				headers: {
					...noStore,
					Location: signInRedirectUrl(context, `${url.pathname}${url.search}`),
				},
			}),
		};
	}

	return {
		response: new Response(
			JSON.stringify({
				error: "This deployment is private. Sign in with Ploy to access it.",
			}),
			{
				status: 401,
				headers: { ...noStore, "Content-Type": "application/json" },
			},
		),
	};
}
