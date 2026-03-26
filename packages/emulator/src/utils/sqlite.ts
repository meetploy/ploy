import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import initSqlJs from "sql.js";
import { ensureDataDir } from "./paths.js";

import type {
	BindParams,
	Database as SqlJsDatabase,
	SqlJsStatic,
	SqlValue,
} from "sql.js";

// Singleton SQL.js initialization
let sqlJsPromise: Promise<SqlJsStatic> | null = null;

function getSqlJs(): Promise<SqlJsStatic> {
	if (!sqlJsPromise) {
		sqlJsPromise = initSqlJs();
	}
	return sqlJsPromise!;
}

// --- Compatibility wrapper ---
// Provides a better-sqlite3-like API on top of sql.js so that
// all service files can remain unchanged.

export interface RunResult {
	changes: number;
	lastInsertRowid: number | bigint;
}

export interface WrappedStatement {
	all: (...params: unknown[]) => unknown[];
	get: (...params: unknown[]) => unknown | undefined;
	run: (...params: unknown[]) => RunResult;
}

export interface WrappedDatabase {
	prepare: (sql: string) => WrappedStatement;
	exec: (sql: string) => void;
	pragma: (pragma: string) => unknown;
	transaction: <T>(fn: () => T) => () => T;
	serialize?: () => Uint8Array;
	dumpToBuffer: () => Promise<Buffer>;
	close: () => void;
}

function bindParams(params: unknown[]): BindParams | undefined {
	if (params.length === 0) {
		return undefined;
	}
	// Flatten: if a single array argument is passed, use it directly
	if (params.length === 1 && Array.isArray(params[0])) {
		return params[0] as BindParams;
	}
	return params as BindParams;
}

function rowToObject(
	columns: string[],
	values: SqlValue[],
): Record<string, unknown> {
	const obj: Record<string, unknown> = {};
	for (let i = 0; i < columns.length; i++) {
		obj[columns[i]] = values[i];
	}
	return obj;
}

function createWrappedDatabase(
	db: SqlJsDatabase,
	filePath?: string,
): WrappedDatabase {
	// Auto-persist helper: writes the database to disk after mutations
	function persist(): void {
		if (filePath) {
			const data = db.export();
			const dir = dirname(filePath);
			if (!existsSync(dir)) {
				mkdirSync(dir, { recursive: true });
			}
			writeFileSync(filePath, Buffer.from(data));
		}
	}

	function prepare(sql: string): WrappedStatement {
		return {
			all(...params: unknown[]): unknown[] {
				const bound = bindParams(params);
				const results = db.exec(sql, bound);
				if (results.length === 0) {
					return [];
				}
				const { columns, values } = results[0];
				return values.map((row) => rowToObject(columns, row));
			},
			get(...params: unknown[]): unknown | undefined {
				const bound = bindParams(params);
				const stmt = db.prepare(sql);
				if (bound) {
					stmt.bind(bound);
				}
				if (stmt.step()) {
					const columns = stmt.getColumnNames();
					const values = stmt.get();
					stmt.free();
					return rowToObject(columns, values);
				}
				stmt.free();
				return undefined;
			},
			run(...params: unknown[]): RunResult {
				const bound = bindParams(params);
				db.run(sql, bound);
				const changes = db.getRowsModified();
				persist();
				return { changes, lastInsertRowid: 0 };
			},
		};
	}

	function exec(sql: string): void {
		db.exec(sql);
		persist();
	}

	function pragma(pragmaStr: string): unknown {
		// Parse "key = value" pragmas
		const eqIndex = pragmaStr.indexOf("=");
		if (eqIndex !== -1) {
			const key = pragmaStr.slice(0, eqIndex).trim();
			const value = pragmaStr.slice(eqIndex + 1).trim();
			db.run(`PRAGMA ${key} = ${value}`);
			persist();
			return undefined;
		}
		// Query pragma
		const results = db.exec(`PRAGMA ${pragmaStr}`);
		if (results.length === 0) {
			return undefined;
		}
		const { columns, values } = results[0];
		if (values.length === 0) {
			return undefined;
		}
		return rowToObject(columns, values[0]);
	}

	function transaction<T>(fn: () => T): () => T {
		return () => {
			db.run("BEGIN TRANSACTION");
			try {
				const result = fn();
				db.run("COMMIT");
				persist();
				return result;
			} catch (err) {
				db.run("ROLLBACK");
				throw err;
			}
		};
	}

	function serialize(): Uint8Array {
		return db.export();
	}

	async function dumpToBuffer(): Promise<Buffer> {
		return Buffer.from(db.export());
	}

	function close(): void {
		persist();
		db.close();
	}

	return { prepare, exec, pragma, transaction, serialize, dumpToBuffer, close };
}

// --- Public API ---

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
  created_at INTEGER DEFAULT (strftime('%s', 'now'))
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
  allow_signups INTEGER NOT NULL DEFAULT 1,
  require_email_verification INTEGER NOT NULL DEFAULT 0,
  require_name INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER DEFAULT (strftime('%s', 'now'))
);

-- Insert default settings if not exists
INSERT OR IGNORE INTO auth_settings (id) VALUES (1);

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

export interface DatabaseManager {
	emulatorDb: WrappedDatabase;
	getDatabase: (bindingName: string) => WrappedDatabase;
	close: () => void;
}

function openWrappedDatabase(
	SQL: SqlJsStatic,
	filePath: string,
): WrappedDatabase {
	let db: SqlJsDatabase;
	if (existsSync(filePath)) {
		const buffer = readFileSync(filePath);
		db = new SQL.Database(buffer);
	} else {
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		db = new SQL.Database();
	}
	return createWrappedDatabase(db, filePath);
}

export async function initializeDatabases(
	projectDir: string,
): Promise<DatabaseManager> {
	const dataDir = ensureDataDir(projectDir);
	const databases = new Map<string, WrappedDatabase>();
	const SQL = await getSqlJs();

	const emulatorDb = openWrappedDatabase(SQL, join(dataDir, "emulator.db"));
	emulatorDb.pragma("journal_mode = WAL");
	emulatorDb.exec(EMULATOR_SCHEMA);
	ensureStateTableCompatibility(emulatorDb);

	function getDatabase(bindingName: string): WrappedDatabase {
		let db = databases.get(bindingName);
		if (!db) {
			db = openWrappedDatabase(SQL, join(dataDir, "db", `${bindingName}.db`));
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

function ensureStateTableCompatibility(db: WrappedDatabase): void {
	const columns = db
		.prepare(`PRAGMA table_info("state_entries")`)
		.all() as Array<{
		name: string;
	}>;
	const columnNames = new Set(columns.map((column) => column.name));

	if (!columnNames.has("metadata")) {
		db.exec(`ALTER TABLE state_entries ADD COLUMN metadata TEXT`);
	}

	if (!columnNames.has("expiration")) {
		db.exec(`ALTER TABLE state_entries ADD COLUMN expiration INTEGER`);
	}

	if (!columnNames.has("encoding")) {
		db.exec(
			`ALTER TABLE state_entries ADD COLUMN encoding TEXT NOT NULL DEFAULT 'text'`,
		);
	}
}
