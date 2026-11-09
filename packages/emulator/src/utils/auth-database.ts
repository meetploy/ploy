import { authSchemaSql, PLOY_AUTH_TABLES } from "@meetploy/tools/auth";

import type { SqliteDatabase } from "./sqlite-db.js";
import type { DatabaseManager } from "./sqlite.js";
import type { PloyConfig } from "@/config/ploy-config.js";
import type { SQLOutputValue } from "node:sqlite";

const USER_COLUMNS = [
	"id",
	"email",
	"email_verified",
	"password_hash",
	"created_at",
	"updated_at",
	"metadata",
] as const;

const MIRROR_FUNCTION = "ploy_mirror_auth_user";

const users = PLOY_AUTH_TABLES.users;

const UPSERT_USER = `INSERT INTO ${users} (${USER_COLUMNS.join(", ")})
VALUES (${USER_COLUMNS.map(() => "?").join(", ")})
ON CONFLICT(id) DO UPDATE SET ${USER_COLUMNS.slice(1)
	.map((column) => `${column} = excluded.${column}`)
	.join(", ")}`;

const userValues = USER_COLUMNS.map((column) => `NEW.${column}`).join(", ");

const MIRROR_TRIGGERS = `
CREATE TEMP TRIGGER IF NOT EXISTS ploy_mirror_auth_users_insert
AFTER INSERT ON main.auth_users
BEGIN SELECT ${MIRROR_FUNCTION}('upsert', NULL, ${userValues}); END;

CREATE TEMP TRIGGER IF NOT EXISTS ploy_mirror_auth_users_update
AFTER UPDATE ON main.auth_users
BEGIN SELECT ${MIRROR_FUNCTION}('upsert', OLD.id, ${userValues}); END;

CREATE TEMP TRIGGER IF NOT EXISTS ploy_mirror_auth_users_delete
AFTER DELETE ON main.auth_users
BEGIN SELECT ${MIRROR_FUNCTION}('delete', OLD.id); END;
`;

/** Databases mirroring each emulator connection's auth users, by name. */
const mirrors = new WeakMap<SqliteDatabase, Map<string, SqliteDatabase>>();

/**
 * An email belongs to one auth user, so a mirrored row holding it under
 * another id is stale (e.g. emulator.db was reset) and gives way.
 */
function upsertUser(db: SqliteDatabase, values: SQLOutputValue[]): void {
	const [id, email] = values;
	db.prepare(`DELETE FROM ${users} WHERE email = ? AND id <> ?`).run(email, id);
	db.prepare(UPSERT_USER).run(...values);
}

function installMirror(
	emulatorDb: SqliteDatabase,
	targets: Map<string, SqliteDatabase>,
): void {
	emulatorDb.function(MIRROR_FUNCTION, (op, oldId, ...values) => {
		for (const db of targets.values()) {
			if (oldId !== null && (op === "delete" || oldId !== values[0])) {
				db.prepare(`DELETE FROM ${users} WHERE id = ?`).run(oldId);
			}
			if (op === "upsert") {
				upsertUser(db, values);
			}
		}
		return null;
	});
	emulatorDb.exec(MIRROR_TRIGGERS);
}

function mirrorAuthUsers(
	dbManager: DatabaseManager,
	databaseName: string,
): void {
	const { emulatorDb } = dbManager;
	let targets = mirrors.get(emulatorDb);
	if (!targets) {
		targets = new Map();
		mirrors.set(emulatorDb, targets);
		installMirror(emulatorDb, targets);
	}
	if (targets.has(databaseName)) {
		return;
	}

	const db = dbManager.getDatabase(databaseName);
	db.exec(authSchemaSql(PLOY_AUTH_TABLES));
	const rows = emulatorDb
		.prepare(`SELECT ${USER_COLUMNS.join(", ")} FROM auth_users`)
		.all() as Array<Record<(typeof USER_COLUMNS)[number], SQLOutputValue>>;
	db.transaction(() => {
		for (const row of rows) {
			upsertUser(
				db,
				USER_COLUMNS.map((column) => row[column]),
			);
		}
	})();
	targets.set(databaseName, db);
}

/**
 * Production creates Ploy Auth's tables in the auth database before running
 * migrations, so application tables sharing it can reference `ploy_users(id)`.
 * Locally, auth lives in emulator.db as `auth_*`: give each of the auth
 * project's databases the production auth schema and keep its `ploy_users`
 * in step with `auth_users`, under the same ids.
 */
export function prepareLocalAuthDatabases(
	config: PloyConfig,
	dbManager: DatabaseManager,
): void {
	const auth = config.auth;
	if (!auth) {
		return;
	}
	for (const [bindingName, databaseName] of Object.entries(config.db ?? {})) {
		if (bindingName !== auth.binding) {
			mirrorAuthUsers(dbManager, databaseName);
		}
	}
}
