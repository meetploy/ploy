/**
 * Converts an unknown error value to an Error instance.
 * Useful for catch blocks where the error type is unknown.
 */
export function ensureError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}
