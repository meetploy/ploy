/**
 * The auth hook runtime shared by every place a worker's `auth` hooks run: the
 * production handler, the generated worker wrapper and the Next.js dev
 * handler.
 *
 * The wrappers embed runAuthHook as source text via
 * Function.prototype.toString(), so it must stay self-contained: no imports and
 * no references to module scope, which a bundler may rename. The Next.js
 * package cannot depend on this package at runtime, so its build copies this
 * file to packages/nextjs/src/auth-hook-runtime.ts.
 */

/** Header the platform sets on a request that runs one auth hook. */
export const AUTH_HOOK_HEADER = "X-Ploy-Auth-Hook";

/** Path of a hook call. Outside `/_ploy/auth/`, which the handler proxies. */
export const AUTH_HOOK_PATH = "/_ploy/auth-hook";

/** Hooks that run before the action and can refuse it. */
export const AUTH_BEFORE_HOOKS = ["beforeSignUp", "beforeSignIn"] as const;

/** Notifications sent after the action; they never block it. */
export const AUTH_AFTER_HOOKS = [
	"afterSignUp",
	"afterSignIn",
	"afterSignOut",
	"afterEmailVerified",
	"afterPasswordReset",
	"afterPasswordChange",
	"afterIdentityLinked",
	"afterIdentityRevoked",
] as const;

export type AuthBeforeHookName = (typeof AUTH_BEFORE_HOOKS)[number];
export type AuthAfterHookName = (typeof AUTH_AFTER_HOOKS)[number];
export type AuthHookName = AuthBeforeHookName | AuthAfterHookName;

/**
 * What the worker answers for one hook call: `skipped` when it exports no such
 * hook, the hook's return value as `result`, or the error it threw.
 */
export interface AuthHookResponse {
	success: boolean;
	skipped?: boolean;
	result?: unknown;
	error?: string;
}

/**
 * Runs the hook named in the `X-Ploy-Auth-Hook` header from the module's
 * `auth` export with the request's JSON `event`, and answers an
 * AuthHookResponse. A thrown error is logged to the deployment's logs.
 */
export async function runAuthHook(
	module: unknown,
	request: Request,
	env: unknown,
	ctx: unknown,
): Promise<Response> {
	const respond = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	const name = request.headers.get("X-Ploy-Auth-Hook") ?? "";
	const hooks =
		module && typeof module === "object"
			? (module as { auth?: unknown }).auth
			: undefined;
	const hook =
		hooks &&
		typeof hooks === "object" &&
		Object.prototype.hasOwnProperty.call(hooks, name)
			? (hooks as Record<string, unknown>)[name]
			: undefined;
	if (typeof hook !== "function") {
		return respond({ success: true, skipped: true });
	}
	const body = (await request.json().catch(() => null)) as {
		event?: unknown;
	} | null;
	try {
		const result: unknown = await (
			hook as (event: unknown, env: unknown, ctx: unknown) => unknown
		)(body?.event ?? {}, env, ctx);
		return respond({ success: true, result: result ?? null });
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error(`Auth hook ${name} failed:`, error);
		return respond(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
}
