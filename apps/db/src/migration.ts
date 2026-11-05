import { randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

/**
 * A foreign_key_check alone cannot detect CASCADE deletions: those leave no
 * orphans. Assert enforcement is OFF before user DDL, then check for orphans
 * before commit. CHECK failures roll back both the migration and its ledger row.
 */
export function guardedMigrationStatements(statements: string[]): string[] {
	for (const statement of statements) {
		const sql = statement.replace(
			/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/,
			"",
		);
		if (/^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) {
			throw new Error(
				"Migration transaction control is not supported; Ploy owns the atomic transaction",
			);
		}
	}
	const guard = `ploy_migration_guard_${randomUUID().replaceAll("-", "")}`;
	return [
		`CREATE TEMP TABLE ${guard} (violations INTEGER NOT NULL CHECK (violations = 0))`,
		`INSERT INTO ${guard} VALUES ((SELECT foreign_keys FROM pragma_foreign_keys))`,
		...statements,
		`INSERT INTO ${guard} SELECT count(*) FROM pragma_foreign_key_check`,
		`DROP TABLE ${guard}`,
	];
}

export function executeBasicMigration(
	db: Database.Database,
	statements: string[],
): void {
	const guarded = guardedMigrationStatements(statements);
	if (db.inTransaction) {
		throw new Error("Cannot start a migration inside an existing transaction");
	}
	try {
		db.pragma("foreign_keys = OFF");
		db.transaction(() => {
			for (const statement of guarded) {
				db.exec(statement);
			}
		})();
	} finally {
		db.pragma("foreign_keys = ON");
	}
}
