import Database from "better-sqlite3";

import { registerVectorFunctions } from "@meetploy/shared";

/**
 * Methods a read-only request may use. `exec`, `migrate` and `dump` are for
 * platform services, never for a caller restricted to reading.
 */
export const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
	"prepare",
	"multi",
	"batch",
]);

export const READ_ONLY_VIOLATION_MESSAGE =
	"This statement would change the database. Only organization owners and admins can run statements that write data or change the schema.";

export class ReadOnlyViolationError extends Error {
	public constructor() {
		super(READ_ONLY_VIOLATION_MESSAGE);
		this.name = "ReadOnlyViolationError";
	}
}

/**
 * Opens a second connection to a local SQLite file with SQLITE_OPEN_READONLY.
 * SQLite refuses every write on it, and unlike `PRAGMA query_only` no
 * statement can switch it back to writable. The caller closes it after the
 * request, so nothing a request does to the connection outlives it.
 */
export function openReadOnlyDatabase(path: string): Database.Database {
	const connection = new Database(path, {
		readonly: true,
		fileMustExist: true,
	});
	registerVectorFunctions(connection);
	return connection;
}

/**
 * Rejects a statement SQLite itself reports as able to write
 * (`sqlite3_stmt_readonly`), before it runs on a read-only connection. The
 * connection would refuse it anyway; this turns the refusal into a clear error
 * and also covers writes to the connection's own temp schema.
 */
export function assertReadOnlyStatement(
	connection: Database.Database,
	statement: Database.Statement,
): void {
	if (connection.readonly && !statement.readonly) {
		throw new ReadOnlyViolationError();
	}
}

function errorChain(error: unknown): unknown[] {
	const chain: unknown[] = [];
	let current = error;
	while (current instanceof Error && !chain.includes(current)) {
		chain.push(current);
		current = current.cause;
	}
	return chain;
}

/**
 * Whether a failed read-only request failed because it tried to write: our
 * own check, SQLite's SQLITE_READONLY, or libSQL answering HTTP 403 because
 * the request carried a read-only token.
 */
export function isReadOnlyViolation(error: unknown): boolean {
	return errorChain(error).some((entry) => {
		if (entry instanceof ReadOnlyViolationError) {
			return true;
		}
		const { code, status } = entry as { code?: unknown; status?: unknown };
		return (
			(typeof code === "string" && code.startsWith("SQLITE_READONLY")) ||
			status === 403
		);
	});
}
