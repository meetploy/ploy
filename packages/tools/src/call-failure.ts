/** The code of a failed `fetch`, and the system call that failed, if any. */
export function callFailureCause(error: unknown): {
	code?: string;
	syscall?: string;
} {
	const { code, name, syscall } = ((error instanceof Error && error.cause) ||
		error) as { code?: unknown; name?: string; syscall?: string };
	// The code of an abort or timeout is a number that says nothing in a log.
	return { code: typeof code === "string" ? code : name, syscall };
}

/** No connection was made, so no handler can have started the work. */
export function wasNeverSent(error: unknown): boolean {
	const { code, syscall } = callFailureCause(error);
	return (
		code === "UND_ERR_CONNECT_TIMEOUT" ||
		syscall === "connect" ||
		syscall === "getaddrinfo"
	);
}
