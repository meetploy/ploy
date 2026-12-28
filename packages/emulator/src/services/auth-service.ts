import { randomUUID } from "node:crypto";

import { Hono } from "hono";

import { error as logError, log } from "@/utils/logger.js";

import {
	AUTH_HOOK_HEADER,
	AUTH_SESSION_DEFAULTS,
	parseAuthScopes,
} from "@meetploy/shared";
import {
	authTables,
	cookieDomainShapeError,
	createAuthHooks,
	createAuthRoutes,
	createMemoryRateLimiter,
	isHostWithinDomain,
	normalizeCookieDomain,
	type AuthEmailSender,
	type AuthHooksRuntime,
	type AuthEmailTemplates,
	type AuthRuntime,
	type AuthSettings,
	type AuthStore,
	isOriginWithinCookieDomain,
} from "@meetploy/tools/auth";

import { captureEmulatorEmail } from "./email-service.js";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export const EMULATOR_AUTH_TABLES = authTables("auth_");

export const EMULATOR_AUTH_TABLE_NAMES = Object.values(EMULATOR_AUTH_TABLES);

/** Email template overrides saved from the dev dashboard, if valid JSON. */
export function parseEmulatorEmailTemplates(
	raw: string | null | undefined,
): AuthEmailTemplates | null {
	if (!raw) {
		return null;
	}
	try {
		const value = JSON.parse(raw) as unknown;
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as AuthEmailTemplates)
			: null;
	} catch {
		return null;
	}
}

const EMULATOR_AUTH_SECRET = "ploy-emulator-dev-secret";

export function isLocalOrigin(origin: string): boolean {
	try {
		const { hostname, protocol } = new URL(origin);
		return (
			(protocol === "http:" || protocol === "https:") &&
			(hostname === "localhost" ||
				hostname === "127.0.0.1" ||
				hostname === "[::1]" ||
				hostname.endsWith(".localhost"))
		);
	} catch {
		return false;
	}
}

/**
 * Why a cookie domain cannot be used under `ploy dev`, or null. Locally the
 * session is shared across `*.localhost` subdomains, e.g. `myapp.localhost`
 * for `app.myapp.localhost` and `api.myapp.localhost`.
 */
export function emulatorCookieDomainError(domain: string): string | null {
	if (!domain.endsWith(".localhost")) {
		return "Use a localhost subdomain such as myapp.localhost";
	}
	return cookieDomainShapeError(domain, []);
}

/** The saved cookie domain when it is valid and covers the app's host. */
export function emulatorCookieDomain(
	raw: string | null | undefined,
	appOrigin: string,
): string | null {
	const domain = raw ? normalizeCookieDomain(raw) : null;
	return domain &&
		!emulatorCookieDomainError(domain) &&
		isHostWithinDomain(new URL(appOrigin).hostname, domain)
		? domain
		: null;
}

/**
 * Social providers for `ploy dev`, configured from the project's environment
 * (`.env`). A provider is enabled once its credentials are present.
 */
export function emulatorAuthProviders(
	env: Record<string, string | undefined>,
): AuthSettings["providers"] {
	const providers: AuthSettings["providers"] = {};
	if (env.PLOY_AUTH_GOOGLE_CLIENT_ID && env.PLOY_AUTH_GOOGLE_CLIENT_SECRET) {
		providers.google = {
			clientId: env.PLOY_AUTH_GOOGLE_CLIENT_ID,
			clientSecret: env.PLOY_AUTH_GOOGLE_CLIENT_SECRET,
			scopes: parseAuthScopes(env.PLOY_AUTH_GOOGLE_SCOPES ?? ""),
			audiences: envList(env.PLOY_AUTH_GOOGLE_AUDIENCES),
			authorizedParties: envList(env.PLOY_AUTH_GOOGLE_AUTHORIZED_PARTIES),
			requireNonce: envFlag(env.PLOY_AUTH_GOOGLE_REQUIRE_NONCE),
		};
	}
	if (env.PLOY_AUTH_GITHUB_CLIENT_ID && env.PLOY_AUTH_GITHUB_CLIENT_SECRET) {
		providers.github = {
			clientId: env.PLOY_AUTH_GITHUB_CLIENT_ID,
			clientSecret: env.PLOY_AUTH_GITHUB_CLIENT_SECRET,
			scopes: parseAuthScopes(env.PLOY_AUTH_GITHUB_SCOPES ?? ""),
		};
	}
	if (
		env.PLOY_AUTH_APPLE_CLIENT_ID &&
		env.PLOY_AUTH_APPLE_TEAM_ID &&
		env.PLOY_AUTH_APPLE_KEY_ID &&
		env.PLOY_AUTH_APPLE_PRIVATE_KEY
	) {
		providers.apple = {
			clientId: env.PLOY_AUTH_APPLE_CLIENT_ID,
			clientSecret: env.PLOY_AUTH_APPLE_PRIVATE_KEY,
			teamId: env.PLOY_AUTH_APPLE_TEAM_ID,
			keyId: env.PLOY_AUTH_APPLE_KEY_ID,
			audiences: envList(env.PLOY_AUTH_APPLE_AUDIENCES),
			requireNonce: envFlag(env.PLOY_AUTH_APPLE_REQUIRE_NONCE),
		};
	}
	return providers;
}

/** A comma- or whitespace-separated list from an env var. */
function envList(value: string | undefined): string[] {
	return (value ?? "").split(/[\s,]+/).filter(Boolean);
}

function envFlag(value: string | undefined): boolean {
	return value === "1" || value?.toLowerCase() === "true";
}

/**
 * Local JWKS URLs for native ID-token sign-in, so tests can sign their own
 * tokens. Only the emulator honors them.
 */
export function emulatorJwksUrls(
	env: Record<string, string | undefined>,
): AuthRuntime["jwksUrls"] {
	return {
		...(env.PLOY_AUTH_GOOGLE_JWKS_URL
			? { google: env.PLOY_AUTH_GOOGLE_JWKS_URL }
			: {}),
		...(env.PLOY_AUTH_APPLE_JWKS_URL
			? { apple: env.PLOY_AUTH_APPLE_JWKS_URL }
			: {}),
	};
}

/**
 * Captures auth emails into the emulator's local inbox, shown in the dev
 * dashboard, and prints the link so it can be followed from the terminal.
 */
export function emulatorEmailSender(db: SqliteDatabase): AuthEmailSender {
	return {
		send(message) {
			captureEmulatorEmail(db, {
				purpose: "auth",
				from: null,
				to: [message.to],
				subject: message.subject,
				html: message.html,
				text: message.text,
			});
			const link = /https?:\/\/\S+/.exec(message.text)?.[0];
			log(
				`Auth email to ${message.to}: ${message.subject}${link ? ` → ${link}` : ""}`,
			);
			return Promise.resolve();
		},
	};
}

function sqliteStore(db: SqliteDatabase): AuthStore {
	return {
		query: <T>(sql: string, params: unknown[] = []) =>
			Promise.resolve(db.prepare(sql).all(...params) as T[]),
		execute: (sql, params = []) => {
			db.prepare(sql).run(...params);
			return Promise.resolve();
		},
		exec: (sql) => {
			db.exec(sql);
			return Promise.resolve();
		},
	};
}

function headerOrigin(value: string | undefined): string | null {
	if (!value) {
		return null;
	}
	try {
		const origin = new URL(value).origin;
		return isLocalOrigin(origin) ? origin : null;
	} catch {
		return null;
	}
}

/**
 * The app origin when a dev proxy (a Next.js rewrite or the worker wrapper)
 * forwards `/_ploy/auth/*` here.
 */
function forwardedOrigin(c: Context): string | null {
	const host = c.req.header("X-Forwarded-Host")?.split(",")[0]?.trim();
	if (!host) {
		return null;
	}
	const proto =
		c.req.header("X-Forwarded-Proto")?.split(",")[0]?.trim() ?? "http";
	return headerOrigin(`${proto}://${host}`);
}

/**
 * Whether a local `PLOY_AUTH` binding sent the request. Dev proxies always set
 * X-Forwarded-Host, so nothing that came through one counts.
 */
function isBindingCall(c: Context): boolean {
	return (
		c.req.header("X-Ploy-Auth-Transport") === "binding" &&
		!c.req.header("X-Forwarded-Host")
	);
}

/**
 * Where the browser reaches the auth routes. Behind a dev proxy that is the
 * app's own origin, matching production; otherwise the emulator's `/auth`.
 * Null for a binding call that names no origin: as in production, it sends no
 * email with a link.
 */
function authBaseUrl(c: Context): string | null {
	const emulatorOrigin = new URL(c.req.url).origin;
	if (isBindingCall(c)) {
		const named = c.req.header("X-Ploy-Public-Origin");
		if (!named) {
			return null;
		}
		const origin = headerOrigin(named) ?? emulatorOrigin;
		return origin === emulatorOrigin
			? `${origin}/auth`
			: `${origin}/_ploy/auth`;
	}
	const forwarded = forwardedOrigin(c);
	return forwarded ? `${forwarded}/_ploy/auth` : `${emulatorOrigin}/auth`;
}

/**
 * Calls the local worker's `auth` hooks the way the platform does, through
 * the same header the worker wrapper answers.
 */
export function emulatorAuthHooks(workerUrl: string): AuthHooksRuntime {
	return createAuthHooks({
		call: (name, event, signal) =>
			fetch(workerUrl, {
				method: "POST",
				headers: {
					[AUTH_HOOK_HEADER]: name,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ event }),
				signal,
			}),
		onError: (err, attempt) => {
			logError(
				`Auth hook ${err.hook} failed${attempt > 1 ? ` after ${String(attempt)} attempts` : ""}: ${err.message}`,
			);
		},
	});
}

/**
 * Ploy Auth for `ploy dev`, backed by the emulator's SQLite database. Password,
 * passkeys and sign-in links (delivered to the local inbox) are always
 * available locally; social providers turn on when their credentials are in
 * the environment. Auth hooks always run against `hookUrl`, the local worker.
 */
export function createEmulatorAuthRoutes(
	db: SqliteDatabase,
	env: Record<string, string | undefined>,
	hookUrl?: string,
) {
	const store = sqliteStore(db);
	const rateLimiter = createMemoryRateLimiter();
	const providers = emulatorAuthProviders(env);
	const jwksUrls = emulatorJwksUrls(env);
	const accessTokenTtl = env.PLOY_AUTH_ACCESS_TOKEN_TTL
		? Number(env.PLOY_AUTH_ACCESS_TOKEN_TTL)
		: undefined;
	const email = emulatorEmailSender(db);
	const hooks = hookUrl ? emulatorAuthHooks(hookUrl) : null;
	// Each emulator database gets its own schema check, so the auth tables are
	// created in this one even if another database was set up in this process.
	const schemaKey = randomUUID();

	const routes = createAuthRoutes({
		resolveRuntime: (c) => {
			const settings = db
				.prepare(
					"SELECT session_token_expiry, session_update_age, session_max_lifetime, session_cookie_cache_max_age, allow_signups, require_name, require_email_verification, verification_link_same_browser, email_templates, cookie_domain FROM auth_settings WHERE id = 1",
				)
				.get() as
				| {
						session_token_expiry: number;
						session_update_age: number;
						session_max_lifetime: number | null;
						session_cookie_cache_max_age: number;
						allow_signups: number;
						require_name: number;
						require_email_verification: number;
						verification_link_same_browser: number;
						email_templates: string | null;
						cookie_domain: string | null;
				  }
				| undefined;
			const baseUrl = authBaseUrl(c);
			const publicOrigin = new URL(baseUrl ?? c.req.url).origin;
			const appOrigin = isBindingCall(c)
				? publicOrigin
				: (headerOrigin(c.req.header("Origin")) ??
					forwardedOrigin(c) ??
					headerOrigin(c.req.header("Referer")) ??
					new URL(c.req.url).origin);
			const cookieDomain = emulatorCookieDomain(
				settings?.cookie_domain,
				publicOrigin,
			);
			const configuredDomain = settings?.cookie_domain
				? normalizeCookieDomain(settings.cookie_domain)
				: null;
			const validatedCookieDomain =
				configuredDomain && !emulatorCookieDomainError(configuredDomain)
					? configuredDomain
					: null;
			return {
				scope: "emulator",
				store,
				schemaKey,
				tables: EMULATOR_AUTH_TABLES,
				secret: EMULATOR_AUTH_SECRET,
				settings: {
					passwordEnabled: true,
					passkeyEnabled: true,
					magicLinkEnabled: true,
					emailCodeEnabled: true,
					allowSignups: (settings?.allow_signups ?? 1) === 1,
					requireName: settings?.require_name === 1,
					sessionExpiry:
						settings?.session_token_expiry ?? AUTH_SESSION_DEFAULTS.expiry,
					sessionUpdateAge: settings?.session_update_age,
					sessionMaxLifetime: settings?.session_max_lifetime,
					sessionCookieCacheMaxAge: settings?.session_cookie_cache_max_age,
					accessTokenTtl,
					requireEmailVerification:
						(settings?.require_email_verification ?? 1) === 1,
					verificationLinkSameBrowser:
						settings?.verification_link_same_browser === 1,
					providers,
					emailTemplates: parseEmulatorEmailTemplates(
						settings?.email_templates,
					),
				},
				authBaseUrl: baseUrl,
				appOrigin,
				isAllowedAppOrigin: (origin: string) =>
					cookieDomain
						? isOriginWithinCookieDomain(origin, cookieDomain, publicOrigin)
						: isLocalOrigin(origin),
				cookieDomain,
				validatedCookieDomain,
				clientIp: null,
				secureCookies: false,
				rateLimiter,
				rpName: "Ploy Dev",
				jwksUrls,
				onWarning: (message, details) => {
					logError(`Auth: ${message} ${JSON.stringify(details)}`);
				},
				email,
				onEmailError: (err, kind) => {
					logError(
						`Auth email (${kind}) failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				},
				hooks,
			};
		},
	});

	const app = new Hono();
	app.use("*", async (c, next) => {
		// Node's fetch, which runs the binding of a local Next.js app, sends this
		// header like a browser does. No binding of a deployment has it.
		if (isBindingCall(c)) {
			c.req.raw.headers.delete("Sec-Fetch-Mode");
		}
		await next();
	});
	app.route("/", routes);
	return app;
}
