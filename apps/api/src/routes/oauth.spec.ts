import { describe, expect, it } from "vitest";

import { app } from "@/index.js";

describe("POST /oauth/token", () => {
	it("returns 400 for an empty body without content type", async () => {
		const response = await app.request("/oauth/token", { method: "POST" });

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "invalid_request",
			error_description: "Request body must be valid JSON",
		});
	});

	it("returns 400 for a non-JSON body", async () => {
		const response = await app.request("/oauth/token", {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: "not json",
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: "invalid_request" });
	});

	it("returns 400 for a JSON body missing required fields", async () => {
		const response = await app.request("/oauth/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		expect(response.status).toBe(400);
	});
});
