import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createTursoDatabase,
	ensureTursoDatabase,
	getTursoPitrOldestTimestamp,
	getTursoPitrRetentionDays,
	getTursoPitrRetentionDaysForPlan,
} from "./turso.js";

describe("turso PITR helpers", () => {
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env = { ...originalEnv };
		delete process.env.TURSO_PITR_RETENTION_DAYS;
	});

	it("maps known Turso plans to retention windows", () => {
		expect(getTursoPitrRetentionDaysForPlan("starter")).toBe(1);
		expect(getTursoPitrRetentionDaysForPlan("developer")).toBe(10);
		expect(getTursoPitrRetentionDaysForPlan("scaler")).toBe(30);
		expect(getTursoPitrRetentionDaysForPlan("pro")).toBe(90);
		expect(getTursoPitrRetentionDaysForPlan("enterprise")).toBe(90);
		expect(getTursoPitrRetentionDaysForPlan("unknown")).toBeNull();
	});

	it("prefers the retention override env var", async () => {
		process.env.TURSO_PITR_RETENTION_DAYS = "14";

		await expect(getTursoPitrRetentionDays()).resolves.toBe(14);
	});

	it("computes the oldest restore point from the configured retention window", async () => {
		process.env.TURSO_PITR_RETENTION_DAYS = "10";

		const referenceDate = new Date("2026-04-11T00:00:00.000Z");
		await expect(getTursoPitrOldestTimestamp(referenceDate)).resolves.toEqual(
			new Date("2026-04-01T00:00:00.000Z"),
		);
	});
});

describe("turso database creation conflict handling", () => {
	const originalEnv = { ...process.env };
	const originalFetch = global.fetch;

	function makeResponse(status: number, body = ""): Response {
		return {
			status,
			ok: status >= 200 && status < 300,
			text: async () => body,
		} as unknown as Response;
	}

	beforeEach(() => {
		process.env = { ...originalEnv };
		process.env.TURSO_API_TOKEN = "test-token";
		process.env.TURSO_ORGANIZATION = "test-org";
		process.env.TURSO_PRIMARY_LOCATION = "ord";
	});

	afterEach(() => {
		global.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it("treats a 409 from the create POST as success when ensuring a database", async () => {
		const fetchMock = vi.fn(
			async (input: string | URL, init?: RequestInit): Promise<Response> => {
				const url = typeof input === "string" ? input : input.toString();
				const method = init?.method ?? "GET";

				// Existence check: database not found yet.
				if (method === "GET" && url.includes("/databases/")) {
					return makeResponse(404);
				}
				// Group lookup: group already exists, so no group POST happens.
				if (method === "GET" && url.includes("/groups/")) {
					return makeResponse(
						200,
						JSON.stringify({ group: { name: "default" } }),
					);
				}
				// Create POST: a concurrent request already created it.
				if (method === "POST" && url.endsWith("/databases")) {
					return makeResponse(
						409,
						JSON.stringify({
							error: "database with name ploy-x already exists",
						}),
					);
				}
				throw new Error(`Unexpected request: ${method} ${url}`);
			},
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		await expect(
			ensureTursoDatabase({ name: "ploy-x" }),
		).resolves.toBeUndefined();
	});

	it("still throws on a 409 for a direct createTursoDatabase call", async () => {
		const fetchMock = vi.fn(
			async (input: string | URL, init?: RequestInit): Promise<Response> => {
				const url = typeof input === "string" ? input : input.toString();
				const method = init?.method ?? "GET";

				if (method === "GET" && url.includes("/groups/")) {
					return makeResponse(
						200,
						JSON.stringify({ group: { name: "default" } }),
					);
				}
				if (method === "POST" && url.endsWith("/databases")) {
					return makeResponse(
						409,
						JSON.stringify({
							error: "database with name ploy-x already exists",
						}),
					);
				}
				throw new Error(`Unexpected request: ${method} ${url}`);
			},
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		await expect(createTursoDatabase({ name: "ploy-x" })).rejects.toThrow(
			/409/,
		);
	});
});
