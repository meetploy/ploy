import { randomUUID } from "node:crypto";

import { error as logError, log } from "@/utils/logger.js";

import { AUTH_HOOK_HEADER } from "@meetploy/shared";
import {
	authTables,
	createAuthHooks,
	createAuthRoutes,
	createMemoryRateLimiter,
	type AuthEmailSender,
	type AuthHooksRuntime,
	type AuthEmailTemplates,
	type AuthSettings,
	type AuthStore,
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
		};
	}
	if (env.PLOY_AUTH_GITHUB_CLIENT_ID && env.PLOY_AUTH_GITHUB_CLIENT_SECRET) {
		providers.github = {
			clientId: env.PLOY_AUTH_GITHUB_CLIENT_ID,
			clientSecret: env.PLOY_AUTH_GITHUB_CLIENT_SECRET,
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
		};
	}
	return providers;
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
 * Where the browser reaches the auth routes. Behind a dev proxy that is the
 * app's own origin, matching production; otherwise the emulator's `/auth`.
 */
function authBaseUrl(c: Context): string {
	const forwarded = forwardedOrigin(c);
	return forwarded
		? `${forwarded}/_ploy/auth`
		: `${new URL(c.req.url).origin}/auth`;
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
	const email = emulatorEmailSender(db);
	const hooks = hookUrl ? emulatorAuthHooks(hookUrl) : null;
	// Each emulator database gets its own schema check, so the auth tables are
	// created in this one even if another database was set up in this process.
	const schemaKey = randomUUID();

	return createAuthRoutes({
		resolveRuntime: (c) => {
			const settings = db
				.prepare(
					"SELECT session_token_expiry, allow_signups, require_name, require_email_verification, email_templates FROM auth_settings WHERE id = 1",
				)
				.get() as
				| {
						session_token_expiry: number;
						allow_signups: number;
						require_name: number;
						require_email_verification: number;
						email_templates: string | null;
				  }
				| undefined;
			const appOrigin =
				headerOrigin(c.req.header("Origin")) ??
				forwardedOrigin(c) ??
				headerOrigin(c.req.header("Referer")) ??
				new URL(c.req.url).origin;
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
					sessionExpiry: settings?.session_token_expiry ?? 604800,
					requireEmailVerification:
						(settings?.require_email_verification ?? 1) === 1,
					providers,
					emailTemplates: parseEmulatorEmailTemplates(
						settings?.email_templates,
					),
				},
				authBaseUrl: authBaseUrl(c),
				appOrigin,
				isAllowedAppOrigin: isLocalOrigin,
				clientIp: null,
				secureCookies: false,
				rateLimiter,
				rpName: "Ploy Dev",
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
}
