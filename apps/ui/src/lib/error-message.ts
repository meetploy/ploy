/** The message of an error or of an API error response. */
export function errorMessage(error: unknown, fallback: string): string {
	if (error && typeof error === "object" && "message" in error) {
		const { message } = error as { message?: unknown };
		if (typeof message === "string" && message) {
			return message;
		}
	}
	return fallback;
}
