import { randomUUID } from "node:crypto";

import { error as logError, log } from "@/utils/logger.js";

import {
	authTables,
	createAuthRoutes,
	createMemoryRateLimiter,
	type AuthEmailSender,
	type AuthEmailTemplates,
	type AuthSettings,
	type AuthStore,
} from "@meetploy/tools/auth";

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

const MAX_EMULATOR_EMAILS = 200;

export interface EmulatorEmailSummary {
	id: string;
	createdAt: string;
	to: string;
	subject: string;
}

export interface EmulatorEmail extends EmulatorEmailSummary {
	html: string;
	text: string;
}

interface EmulatorEmailRow {
	id: string;
	created_at: string;
	to_address: string;
	subject: string;
	html: string;
	text: string;
}

/**
 * Captures auth emails into the emulator's local inbox, shown in the dev
 * dashboard, and prints the link so it can be followed from the terminal.
 */
export function emulatorEmailSender(db: SqliteDatabase): AuthEmailSender {
	return {
		send(message) {
			db.prepare(
				"INSERT INTO auth_emails (id, created_at, to_address, subject, html, text) VALUES (?, ?, ?, ?, ?, ?)",
			).run(
				randomUUID(),
				new Date().toISOString(),
				message.to,
				message.subject,
				message.html,
				message.text,
			);
			db.prepare(
				"DELETE FROM auth_emails WHERE id NOT IN (SELECT id FROM auth_emails ORDER BY created_at DESC LIMIT ?)",
			).run(MAX_EMULATOR_EMAILS);
			const link = /https?:\/\/\S+/.exec(message.text)?.[0];
			log(
				`Auth email to ${message.to}: ${message.subject}${link ? ` → ${link}` : ""}`,
			);
			return Promise.resolve();
		},
	};
}

export function listEmulatorEmails(db: SqliteDatabase): EmulatorEmailSummary[] {
	const rows = db
		.prepare(
			"SELECT id, created_at, to_address, subject FROM auth_emails ORDER BY created_at DESC",
		)
		.all() as Pick<
		EmulatorEmailRow,
		"id" | "created_at" | "to_address" | "subject"
	>[];
	return rows.map((row) => ({
		id: row.id,
		createdAt: row.created_at,
		to: row.to_address,
		subject: row.subject,
	}));
}

export function getEmulatorEmail(
	db: SqliteDatabase,
	id: string,
): EmulatorEmail | null {
	const row = db.prepare("SELECT * FROM auth_emails WHERE id = ?").get(id) as
		| EmulatorEmailRow
		| undefined;
	return row
		? {
				id: row.id,
				createdAt: row.created_at,
				to: row.to_address,
				subject: row.subject,
				html: row.html,
				text: row.text,
			}
		: null;
}

export function clearEmulatorEmails(db: SqliteDatabase): void {
	db.prepare("DELETE FROM auth_emails").run();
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
 * Ploy Auth for `ploy dev`, backed by the emulator's SQLite database. Password,
 * passkeys and sign-in links (delivered to the local inbox) are always
 * available locally; social providers turn on when their credentials are in
 * the environment.
 */
export function createEmulatorAuthRoutes(
	db: SqliteDatabase,
	env: Record<string, string | undefined>,
) {
	const store = sqliteStore(db);
	const rateLimiter = createMemoryRateLimiter();
	const providers = emulatorAuthProviders(env);
	const email = emulatorEmailSender(db);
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
					requireEmailVerification: settings?.require_email_verification === 1,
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
			};
		},
	});
}
