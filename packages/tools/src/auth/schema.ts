import type { AuthTables } from "./types.js";

export function authTables(prefix: string): AuthTables {
	return {
		users: `${prefix}users`,
		sessions: `${prefix}sessions`,
		identities: `${prefix}identities`,
		passkeys: `${prefix}passkeys`,
		tokens: `${prefix}tokens`,
		refreshTokens: `${prefix}refresh_tokens`,
	};
}

/** Table names inside a deployed project's auth database. */
export const PLOY_AUTH_TABLES = authTables("ploy_");

/**
 * Provider tokens on an identity. The tokens are sealed with
 * `sealProviderToken`; `scopes` is the space-separated granted scope list.
 */
const IDENTITY_TOKEN_COLUMNS = [
	"access_token TEXT",
	"refresh_token TEXT",
	"token_expires_at TEXT",
	"scopes TEXT",
	// The client ID the stored tokens were issued to, when not the provider's
	// configured one, e.g. an iOS bundle ID.
	"token_client_id TEXT",
];

/**
 * `screening_exempt` is 1 once an admin vouched for the account, e.g. by
 * resending its verification email: sign-up screening no longer refuses it.
 */
const USER_COLUMNS = ["screening_exempt INTEGER NOT NULL DEFAULT 0"];

/**
 * `transport` is `cookie` for browser sessions and `token` for native
 * sessions, which renew through a rotating refresh token instead of sliding.
 */
const SESSION_COLUMNS = ["transport TEXT NOT NULL DEFAULT 'cookie'"];

export interface AuthSchemaRunner {
	query: <T>(sql: string) => Promise<T[]>;
	exec: (sql: string) => Promise<void>;
}

/**
 * Creates missing auth tables and adds columns introduced since a database's
 * tables were created. Safe to run concurrently and repeatedly.
 */
export async function migrateAuthSchema(
	runner: AuthSchemaRunner,
	tables: AuthTables = PLOY_AUTH_TABLES,
): Promise<void> {
	await runner.exec(authSchemaSql(tables));
	await addMissingColumns(runner, tables.users, USER_COLUMNS);
	await addMissingColumns(runner, tables.identities, IDENTITY_TOKEN_COLUMNS);
	await addMissingColumns(runner, tables.sessions, SESSION_COLUMNS);
}

async function addMissingColumns(
	runner: AuthSchemaRunner,
	table: string,
	columns: string[],
): Promise<void> {
	const existing = new Set(
		(
			await runner.query<{ name: string }>(
				`SELECT name FROM pragma_table_info('${table}')`,
			)
		).map((column) => column.name),
	);
	for (const column of columns) {
		if (existing.has(column.split(" ")[0])) {
			continue;
		}
		try {
			await runner.exec(`ALTER TABLE ${table} ADD COLUMN ${column};`);
		} catch (error) {
			if (!String(error).includes("duplicate column")) {
				throw error;
			}
		}
	}
}

/**
 * Idempotent SQLite DDL for the auth tables. `password_hash` is an empty string
 * for accounts without a password (social or passkey only); older databases
 * declare it NOT NULL without a default, so writers always set it explicitly.
 */
export function authSchemaSql(tables: AuthTables = PLOY_AUTH_TABLES): string {
	const { users, sessions, identities, passkeys, tokens, refreshTokens } =
		tables;
	return `
CREATE TABLE IF NOT EXISTS ${users} (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  metadata TEXT,
  ${USER_COLUMNS.join(",\n  ")}
);

CREATE TABLE IF NOT EXISTS ${sessions} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ${users}(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked INTEGER NOT NULL DEFAULT 0,
  ${SESSION_COLUMNS.join(",\n  ")}
);

CREATE TABLE IF NOT EXISTS ${identities} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ${users}(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  profile TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  ${IDENTITY_TOKEN_COLUMNS.join(",\n  ")},
  UNIQUE (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS ${passkeys} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ${users}(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  device_type TEXT,
  backed_up INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS ${tokens} (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  email TEXT NOT NULL,
  user_id TEXT,
  metadata TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ${refreshTokens} (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ${sessions}(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT,
  successor TEXT
);

CREATE INDEX IF NOT EXISTS idx_${users}_email ON ${users}(email);
CREATE INDEX IF NOT EXISTS idx_${sessions}_user_id ON ${sessions}(user_id);
CREATE INDEX IF NOT EXISTS idx_${sessions}_hash ON ${sessions}(token_hash);
CREATE INDEX IF NOT EXISTS idx_${sessions}_expires ON ${sessions}(expires_at);
CREATE INDEX IF NOT EXISTS idx_${identities}_user_id ON ${identities}(user_id);
CREATE INDEX IF NOT EXISTS idx_${passkeys}_user_id ON ${passkeys}(user_id);
CREATE INDEX IF NOT EXISTS idx_${tokens}_expires ON ${tokens}(expires_at);
CREATE INDEX IF NOT EXISTS idx_${refreshTokens}_session_id ON ${refreshTokens}(session_id);
`;
}
