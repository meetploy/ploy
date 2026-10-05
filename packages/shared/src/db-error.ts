/**
 * Error-response handling shared by every DB service client.
 *
 * The DB service answers a rejected request with a JSON body carrying the
 * reason (`{ success: false, error: "..." }`), and the reasons that matter most
 * to worker authors are their own mistakes: too many bound params, an oversized
 * statement, a batch that is too long. Clients that reported `response
 * .statusText` turned all of those into an opaque "Bad Request", so read the
 * body instead and only fall back to the status when there is nothing in it.
 */

interface DbErrorResponse {
	status: number;
	statusText: string;
	text: () => Promise<string>;
}

export async function readDbErrorMessage(
	response: DbErrorResponse,
): Promise<string> {
	let body = "";
	try {
		body = await response.text();
	} catch {
		body = "";
	}

	if (body) {
		try {
			const parsed: unknown = JSON.parse(body);
			if (parsed && typeof parsed === "object" && "error" in parsed) {
				const { error } = parsed as { error?: unknown };
				if (typeof error === "string" && error) {
					return error;
				}
			}
		} catch {
			// Not JSON — the raw body is still more useful than the status text.
		}

		return body;
	}

	return response.statusText || `HTTP ${String(response.status)}`;
}

/**
 * The same helper as plain JS, for injection into the worker runtime code
 * strings (which cannot import from this package).
 */
export const DB_ERROR_RUNTIME_CODE = `
async function readDbErrorMessage(response) {
	let body = "";
	try {
		body = await response.text();
	} catch {
		body = "";
	}

	if (body) {
		try {
			const parsed = JSON.parse(body);
			if (parsed && typeof parsed === "object" && typeof parsed.error === "string" && parsed.error) {
				return parsed.error;
			}
		} catch {
			// Not JSON — the raw body is still more useful than the status text.
		}

		return body;
	}

	return response.statusText || "HTTP " + String(response.status);
}
`;
