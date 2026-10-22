import {
	authTables,
	createAuthRoutes,
	createMemoryRateLimiter,
	type AuthSettings,
	type AuthStore,
} from "@meetploy/tools/auth";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export const EMULATOR_AUTH_TABLES = authTables("auth_");

export const EMULATOR_AUTH_TABLE_NAMES = Object.values(EMULATOR_AUTH_TABLES);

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
 * Ploy Auth for `ploy dev`, backed by the emulator's SQLite database. Password
 * and passkeys are always available locally; social providers turn on when
 * their credentials are in the environment.
 */
export function createEmulatorAuthRoutes(
	db: SqliteDatabase,
	env: Record<string, string | undefined>,
) {
	const store = sqliteStore(db);
	const rateLimiter = createMemoryRateLimiter();
	const providers = emulatorAuthProviders(env);

	return createAuthRoutes({
		resolveRuntime: (c) => {
			const settings = db
				.prepare(
					"SELECT session_token_expiry, allow_signups, require_name FROM auth_settings WHERE id = 1",
				)
				.get() as
				| {
						session_token_expiry: number;
						allow_signups: number;
						require_name: number;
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
				tables: EMULATOR_AUTH_TABLES,
				secret: EMULATOR_AUTH_SECRET,
				settings: {
					passwordEnabled: true,
					passkeyEnabled: true,
					allowSignups: (settings?.allow_signups ?? 1) === 1,
					requireName: settings?.require_name === 1,
					sessionExpiry: settings?.session_token_expiry ?? 604800,
					providers,
				},
				authBaseUrl: authBaseUrl(c),
				appOrigin,
				isAllowedAppOrigin: isLocalOrigin,
				clientIp: null,
				secureCookies: false,
				rateLimiter,
				rpName: "Ploy Dev",
			};
		},
	});
}
