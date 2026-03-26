/**
 * Ensures an error has a proper stack trace.
 * Some errors (like SyntaxError) may only have a message without a full stack trace.
 * This function captures the stack trace if it's missing or incomplete.
 */
export function ensureStackTrace(error: unknown): Error {
	if (!(error instanceof Error)) {
		return new Error(String(error));
	}

	// If the stack trace is missing or only contains a single line (no actual trace),
	// capture a new stack trace
	if (!error.stack || !error.stack.includes("\n")) {
		Error.captureStackTrace(error);
	}

	return error;
}

function serializeErrorCause(error: unknown, depth = 0): unknown {
	if (depth >= 5) {
		return "[Truncated error cause chain]";
	}

	if (error instanceof Error) {
		const ensuredError = ensureStackTrace(error);
		return {
			name: ensuredError.name,
			message: ensuredError.message,
			stack: ensuredError.stack,
			cause:
				ensuredError.cause === undefined
					? undefined
					: serializeErrorCause(ensuredError.cause, depth + 1),
		};
	}

	if (error && typeof error === "object") {
		return Object.fromEntries(Object.entries(error));
	}

	return error;
}

/**
 * Formats an error for logging with full details including stack trace.
 */
export function formatError(error: unknown): {
	name: string;
	message: string;
	stack?: string;
	cause?: unknown;
} {
	const err = ensureStackTrace(error);

	return {
		name: err.name,
		message: err.message,
		stack: err.stack,
		cause:
			err.cause === undefined ? undefined : serializeErrorCause(err.cause, 1),
	};
}
