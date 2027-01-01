// Classifies "the database is not reachable right now" failures.
//
// Callers use this to avoid pointless work during an outage: once one query
// fails because the pool cannot hand out a connection, every following query in
// the same cycle will fail the same way, ten seconds at a time. Drizzle wraps
// driver errors ("Failed query: select ..."), and node-postgres wraps its own,
// so the whole cause chain has to be inspected.

const MAX_CAUSE_DEPTH = 10;

// node-postgres / libuv connection level failures, plus the PostgreSQL SQLSTATE
// classes that mean the server is up but refusing or dropping connections:
// class 08 (connection exception), 53300 (too_many_connections),
// 57P01/57P02/57P03 (admin shutdown, crash shutdown, cannot connect now).
const CONNECTION_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
	"ETIMEDOUT",
	"08000",
	"08001",
	"08003",
	"08004",
	"08006",
	"08007",
	"08P01",
	"53300",
	"57P01",
	"57P02",
	"57P03",
]);

// pg and pg-pool raise several of these as plain Errors with no code at all.
const CONNECTION_ERROR_MESSAGES = [
	"timeout exceeded when trying to connect",
	"connection terminated",
	"connection ended unexpectedly",
	"client has encountered a connection error",
	"server closed the connection unexpectedly",
	"too many clients already",
	"the database system is starting up",
	"the database system is shutting down",
	"terminating connection",
	"connect etimedout",
	"getaddrinfo",
];

function matches(error: object): boolean {
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string" && CONNECTION_ERROR_CODES.has(code)) {
		return true;
	}

	const message = (error as { message?: unknown }).message;
	if (typeof message !== "string") {
		return false;
	}

	const normalized = message.toLowerCase();
	return CONNECTION_ERROR_MESSAGES.some((needle) =>
		normalized.includes(needle),
	);
}

function check(error: unknown, seen: Set<unknown>, depth: number): boolean {
	let current: unknown = error;

	for (; depth < MAX_CAUSE_DEPTH; depth++) {
		if (typeof current !== "object" || current === null || seen.has(current)) {
			return false;
		}
		seen.add(current);

		if (matches(current)) {
			return true;
		}

		if (
			current instanceof AggregateError &&
			current.errors.some((inner) => check(inner, seen, depth + 1))
		) {
			return true;
		}

		current = (current as { cause?: unknown }).cause;
	}

	return false;
}

export function isDatabaseUnavailableError(error: unknown): boolean {
	return check(error, new Set(), 0);
}

/**
 * A table that this code already knows and the database does not: the API
 * applies migrations when it starts, so other services can run ahead of them.
 */
export function isUndefinedTableError(error: unknown): boolean {
	return hasSqlState(error, "42P01");
}

export function isUniqueViolationError(error: unknown): boolean {
	return hasSqlState(error, "23505");
}

function hasSqlState(error: unknown, code: string): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
		if ((current as { code?: unknown }).code === code) {
			return true;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}
