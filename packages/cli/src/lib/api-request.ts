/* eslint-disable no-console */
import { ApiClientError } from "./api-client.js";

/**
 * Resolves a typed client call to its data, or throws `ApiClientError` with
 * the API's message.
 */
export async function requireData<T>(
	request: Promise<unknown>,
	fallbackMessage: string,
): Promise<T> {
	const { data, error, response } = (await request) as {
		data?: T;
		error?: { message?: string };
		response: Response;
	};
	if (error || data === undefined) {
		throw new ApiClientError(
			error?.message ?? fallbackMessage,
			response.status,
		);
	}
	return data;
}

/**
 * Prints an API error (plus a hint for its status) and exits. Anything else
 * is rethrown.
 */
export function exitOnApiError(
	error: unknown,
	hints: Partial<Record<number, string>> = {},
): never {
	if (!(error instanceof ApiClientError)) {
		throw error;
	}
	console.error(`Error: ${error.message}`);
	const hint = hints[error.status];
	if (hint) {
		console.error(hint);
	}
	process.exit(1);
}
