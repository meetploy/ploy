import { describe, expect, test } from "vitest";

import { readDbErrorMessage } from "./db-error.js";

function createResponse(
	body: string,
	status = 400,
	statusText = "Bad Request",
): { status: number; statusText: string; text: () => Promise<string> } {
	return {
		status,
		statusText,
		text: async () => await Promise.resolve(body),
	};
}

describe("readDbErrorMessage", () => {
	test("returns the error field from the DB service response body", async () => {
		const response = createResponse(
			JSON.stringify({
				results: [],
				success: false,
				error:
					"Statement with 301 bound params exceeds DB_MAX_SQL_BOUND_PARAMS (100)",
			}),
		);

		await expect(readDbErrorMessage(response)).resolves.toBe(
			"Statement with 301 bound params exceeds DB_MAX_SQL_BOUND_PARAMS (100)",
		);
	});

	test("returns the raw body when it is not JSON", async () => {
		await expect(
			readDbErrorMessage(createResponse("Unknown method")),
		).resolves.toBe("Unknown method");
	});

	test("returns the raw body when the JSON carries no error field", async () => {
		const body = JSON.stringify({ success: false });
		await expect(readDbErrorMessage(createResponse(body))).resolves.toBe(body);
	});

	test("falls back to the status text for an empty body", async () => {
		await expect(readDbErrorMessage(createResponse(""))).resolves.toBe(
			"Bad Request",
		);
	});

	test("falls back to the status code when there is no status text", async () => {
		await expect(readDbErrorMessage(createResponse("", 500, ""))).resolves.toBe(
			"HTTP 500",
		);
	});

	test("falls back to the status text when the body cannot be read", async () => {
		await expect(
			readDbErrorMessage({
				status: 400,
				statusText: "Bad Request",
				text: async () => await Promise.reject(new Error("stream closed")),
			}),
		).resolves.toBe("Bad Request");
	});
});
