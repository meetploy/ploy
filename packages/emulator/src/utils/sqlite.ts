import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DbLimitError, validateExec } from "@meetploy/shared";
import {
	escapeSqlString,
	PLOY_DB_MIGRATIONS_TABLE,
	resolveMigrationTargets,
	type MigrationTarget,
} from "@meetploy/tools/cli";

import { prepareLocalAuthDatabases } from "./auth-database.js";
import { ensureDataDir } from "./paths.js";
import { openDatabase, type SqliteDatabase } from "./sqlite-db.js";

import type { PloyConfig } from "@/config/ploy-config.js";

export interface WorkspaceProject {
	name: string;
	dir: string;
	config: PloyConfig;
}

const EMULATOR_SCHEMA = `
-- Queue messages table
CREATE TABLE IF NOT EXISTS queue_messages (
  id TEXT PRIMARY KEY,
  queue_name TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  attempt INTEGER DEFAULT 0,
  delivery_id TEXT,
  visible_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  updated_at INTEGER DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_queue_messages_status
  ON queue_messages(queue_name, status, visible_at);

-- Workflow executions table
CREATE TABLE IF NOT EXISTS workflow_executions (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  input TEXT,
  output TEXT,
  error TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  dispatched_at INTEGER,
  -- Epoch milliseconds a step.sleep() ends at; the other times are seconds.
  resume_at INTEGER,
  -- Dispatch target registered by the Next.js dev handler.
  dispatch_url TEXT
);

CREATE INDEX IF NOT EXISTS idx_workflow_executions_status
  ON workflow_executions(workflow_name, status);

-- Workflow steps table
CREATE TABLE IF NOT EXISTS workflow_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  output TEXT,
  error TEXT,
  duration_ms INTEGER,
  attempt INTEGER,
  max_retries INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  FOREIGN KEY (execution_id) REFERENCES workflow_executions(id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_steps_execution
  ON workflow_steps(execution_id, step_index);

-- Auth users table
CREATE TABLE IF NOT EXISTS auth_users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_users_email
  ON auth_users(email);

-- Auth sessions table
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
  ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_hash
  ON auth_sessions(token_hash);

-- Auth settings table
CREATE TABLE IF NOT EXISTS auth_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session_token_expiry INTEGER NOT NULL DEFAULT 604800,
  session_update_age INTEGER NOT NULL DEFAULT 86400,
  session_max_lifetime INTEGER,
  session_cookie_cache_max_age INTEGER NOT NULL DEFAULT 0,
  allow_signups INTEGER NOT NULL DEFAULT 1,
  require_email_verification INTEGER NOT NULL DEFAULT 1,
  verification_link_same_browser INTEGER NOT NULL DEFAULT 0,
  require_name INTEGER NOT NULL DEFAULT 0,
  email_templates TEXT,
  cookie_domain TEXT,
  seeded INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER DEFAULT (strftime('%s', 'now'))
);

-- Insert default settings if not exists
INSERT OR IGNORE INTO auth_settings (id) VALUES (1);

-- Auth and worker emails captured locally instead of being sent
CREATE TABLE IF NOT EXISTS auth_emails (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  text TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'auth',
  from_address TEXT,
  cc_address TEXT,
  bcc_address TEXT,
  reply_to_address TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_emails_created
  ON auth_emails(created_at);

-- Cache entries table
CREATE TABLE IF NOT EXISTS cache_entries (
  cache_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (cache_name, key)
);

-- State entries table (durable key-value store, no expiry)
CREATE TABLE IF NOT EXISTS state_entries (
  state_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  metadata TEXT,
  expiration INTEGER,
  encoding TEXT NOT NULL DEFAULT 'text',
  PRIMARY KEY (state_name, key)
);

-- File storage entries table (metadata for stored files)
CREATE TABLE IF NOT EXISTS fs_entries (
  fs_name TEXT NOT NULL,
  key TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  etag TEXT,
  cache_control TEXT,
  content_disposition TEXT,
  custom_metadata TEXT,
  PRIMARY KEY (fs_name, key)
);

-- Cron executions table
CREATE TABLE IF NOT EXISTS cron_executions (
  id TEXT PRIMARY KEY,
  cron_name TEXT NOT NULL,
  cron_expression TEXT NOT NULL,
  status TEXT DEFAULT 'running',
  error TEXT,
  duration_ms INTEGER,
  triggered_at INTEGER NOT NULL,
  completed_at INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_cron_executions_name
  ON cron_executions(cron_name, triggered_at);

-- Timer entries table (durable timers, optionally recurring)
CREATE TABLE IF NOT EXISTS timer_entries (
  id TEXT NOT NULL,
  timer_name TEXT NOT NULL,
  scheduled_time INTEGER NOT NULL,
  payload TEXT,
  interval_ms INTEGER,
  status TEXT DEFAULT 'pending',
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  PRIMARY KEY (timer_name, id)
);

CREATE INDEX IF NOT EXISTS idx_timer_entries_status_time
  ON timer_entries(status, scheduled_time);

-- Timer execution log
CREATE TABLE IF NOT EXISTS timer_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timer_id TEXT NOT NULL,
  timer_name TEXT NOT NULL,
  scheduled_time INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  error TEXT,
  duration_ms INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_timer_executions_name
  ON timer_executions(timer_name, created_at);
`;

/** Creates the emulator tables and upgrades ones created by older versions. */
export function applyEmulatorSchema(db: SqliteDatabase): void {
	db.exec(EMULATOR_SCHEMA);
	ensureTableCompatibility(db);
}

export interface DatabaseManager {
	emulatorDb: SqliteDatabase;
	getDatabase: (bindingName: string) => SqliteDatabase;
	close: () => void;
}

export function initializeDatabases(
	projectDir: string,
	workspaceRoot?: string,
): DatabaseManager {
	const dataDir = ensureDataDir(projectDir, workspaceRoot);
	const databases = new Map<string, SqliteDatabase>();

	const emulatorDb = openDatabase(join(dataDir, "emulator.db"));
	emulatorDb.pragma("journal_mode = WAL");
	applyEmulatorSchema(emulatorDb);

	function getDatabase(bindingName: string): SqliteDatabase {
		let db = databases.get(bindingName);
		if (!db) {
			db = openDatabase(join(dataDir, "db", `${bindingName}.db`));
			db.pragma("journal_mode = WAL");
			databases.set(bindingName, db);
		}
		return db;
	}

	function close(): void {
		emulatorDb.close();
		for (const db of databases.values()) {
			db.close();
		}
		databases.clear();
	}

	return {
		emulatorDb,
		getDatabase,
		close,
	};
}

/**
 * Applies migrations across an entire workspace. Throws when two projects
 * own non-empty migrations targeting the same resource (database name) so
 * that a single project owns each shared resource's schema.
 */
export function applyWorkspaceMigrations(
	projects: WorkspaceProject[],
	dbManager: DatabaseManager,
): void {
	const ownerByDatabase = new Map<string, WorkspaceProject>();

	const allTargets: Array<{
		owner: WorkspaceProject;
		target: MigrationTarget;
	}> = [];

	for (const project of projects) {
		const targets = resolveMigrationTargets(project.dir, project.config);
		for (const target of targets) {
			if (target.files.length === 0) {
				continue;
			}
			const existing = ownerByDatabase.get(target.databaseName);
			if (existing) {
				throw new Error(
					`Migrations conflict: both '${existing.name}' (${existing.dir}) and '${project.name}' (${project.dir}) ` +
						`define migrations for resource '${target.databaseName}' (binding '${target.bindingName}'). ` +
						`Only one project may own migrations for a shared resource.`,
				);
			}
			ownerByDatabase.set(target.databaseName, project);
			allTargets.push({ owner: project, target });
		}
	}

	for (const project of projects) {
		prepareLocalAuthDatabases(project.config, dbManager);
	}

	for (const { target } of allTargets) {
		applyMigrationTarget(target, dbManager);
	}
}

export function applyProjectDbMigrations(
	projectDir: string,
	config: PloyConfig,
	dbManager: DatabaseManager,
	configDir = projectDir,
): void {
	const targets = resolveMigrationTargets(projectDir, config, configDir);
	prepareLocalAuthDatabases(config, dbManager);

	for (const target of targets) {
		applyMigrationTarget(target, dbManager);
	}
}

function applyMigrationTarget(
	target: MigrationTarget,
	dbManager: DatabaseManager,
): void {
	const db = dbManager.getDatabase(target.databaseName);
	db.exec(`
CREATE TABLE IF NOT EXISTS ${PLOY_DB_MIGRATIONS_TABLE} (
  filename TEXT PRIMARY KEY,
  executed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

	const appliedRows = db
		.prepare(
			`SELECT filename FROM ${PLOY_DB_MIGRATIONS_TABLE} ORDER BY filename ASC`,
		)
		.all() as Array<{ filename: string }>;
	const appliedFilenames = new Set(
		appliedRows.map((row) => String(row.filename)),
	);

	for (const filename of target.files) {
		if (appliedFilenames.has(filename)) {
			continue;
		}

		const rawSql = readFileSync(join(target.migrationsDir, filename), "utf-8");
		const sql = rawSql.trim();
		if (sql.length === 0) {
			continue;
		}

		const migrationSql = sql.endsWith(";") ? sql : `${sql};`;
		const escapedFilename = escapeSqlString(filename);

		// Migrations reach production as a single `exec`, so hold them to the
		// same caps here instead of letting them fail at deploy time.
		try {
			validateExec(migrationSql);
		} catch (error) {
			if (error instanceof DbLimitError) {
				throw new DbLimitError(`Migration ${filename}: ${error.message}`);
			}
			throw error;
		}

		// Like production, run with foreign keys off, so a migration can rebuild
		// a referenced table, and reject it if it leaves any violation behind.
		db.pragma("foreign_keys = OFF");
		try {
			db.transaction(() => {
				db.exec(migrationSql);
				const violations = db
					.prepare("SELECT * FROM pragma_foreign_key_check")
					.all() as Array<{ table: string; parent: string }>;
				if (violations.length > 0) {
					const [{ table, parent }] = violations;
					throw new Error(
						`Migration ${filename} leaves ${String(violations.length)} foreign key violation(s), e.g. ${table} -> ${parent}`,
					);
				}
				db.exec(`
INSERT INTO ${PLOY_DB_MIGRATIONS_TABLE} (filename)
VALUES ('${escapedFilename}');
`);
			})();
		} finally {
			db.pragma("foreign_keys = ON");
		}

		appliedFilenames.add(filename);
	}
}

/** Adds columns introduced after a table was first created. */
function ensureColumns(
	db: SqliteDatabase,
	table: string,
	columns: Record<string, string>,
): void {
	const existing = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
		name: string;
	}>;
	const columnNames = new Set(existing.map((column) => column.name));
	for (const [name, definition] of Object.entries(columns)) {
		if (!columnNames.has(name)) {
			db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
		}
	}
}

function ensureTableCompatibility(db: SqliteDatabase): void {
	ensureColumns(db, "queue_messages", {
		last_error: "TEXT",
	});
	ensureColumns(db, "state_entries", {
		metadata: "TEXT",
		expiration: "INTEGER",
		encoding: "TEXT NOT NULL DEFAULT 'text'",
	});
	ensureColumns(db, "auth_settings", {
		email_templates: "TEXT",
		session_update_age: "INTEGER NOT NULL DEFAULT 86400",
		session_max_lifetime: "INTEGER",
		session_cookie_cache_max_age: "INTEGER NOT NULL DEFAULT 0",
		cookie_domain: "TEXT",
		verification_link_same_browser: "INTEGER NOT NULL DEFAULT 0",
		seeded: "INTEGER NOT NULL DEFAULT 0",
	});
	db.exec(
		`UPDATE auth_settings SET session_update_age = session_token_expiry / 2 WHERE session_update_age >= session_token_expiry`,
	);
	ensureColumns(db, "auth_emails", {
		purpose: "TEXT NOT NULL DEFAULT 'auth'",
		from_address: "TEXT",
		cc_address: "TEXT",
		bcc_address: "TEXT",
		reply_to_address: "TEXT",
	});
	ensureColumns(db, "workflow_executions", {
		dispatched_at: "INTEGER",
		resume_at: "INTEGER",
		dispatch_url: "TEXT",
	});
	ensureColumns(db, "fs_entries", {
		etag: "TEXT",
		cache_control: "TEXT",
		content_disposition: "TEXT",
		custom_metadata: "TEXT",
	});
}
