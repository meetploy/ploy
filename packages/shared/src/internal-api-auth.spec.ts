import { describe, expect, it } from "vitest";

import {
	createInternalApiAuthHeaders,
	getInternalApiSecret,
	verifyInternalApiRequest,
} from "./internal-api-auth.js";

const SECRET = "test-internal-api-secret";
const NOW = new Date("2026-08-21T10:00:00Z").getTime();
const URL =
	"http://internal/deployment-resolver/runtime/project-1/deployment-1?host=example.com";

describe("internal API authentication", () => {
	it("authenticates the exact method, path, and query", async () => {
		const headers = await createInternalApiAuthHeaders("GET", URL, SECRET, NOW);
		const request = new Request(URL, { headers });

		await expect(verifyInternalApiRequest(request, SECRET, NOW)).resolves.toBe(
			true,
		);
	});

	it("rejects a signature replayed for another deployment", async () => {
		const headers = await createInternalApiAuthHeaders("GET", URL, SECRET, NOW);
		const request = new Request(URL.replace("deployment-1", "deployment-2"), {
			headers,
		});

		await expect(verifyInternalApiRequest(request, SECRET, NOW)).resolves.toBe(
			false,
		);
	});

	it("rejects expired signatures", async () => {
		const headers = await createInternalApiAuthHeaders("GET", URL, SECRET, NOW);
		const request = new Request(URL, { headers });

		await expect(
			verifyInternalApiRequest(request, SECRET, NOW + 30_001),
		).resolves.toBe(false);
	});

	it("requires an explicit secret in production", () => {
		expect(() => getInternalApiSecret(undefined, "production")).toThrow(
			"PLOY_INTERNAL_API_SECRET must be set in production",
		);
	});
});
