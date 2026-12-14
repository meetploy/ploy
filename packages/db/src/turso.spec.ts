import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";

import {
	createTursoDatabase,
	ensureTursoDatabase,
	resetTursoDatabaseReadiness,
	getTursoPitrOldestTimestamp,
	getTursoPitrRetentionDays,
	getTursoPitrRetentionDaysForPlan,
	getTursoReadOnlyGroupAuthToken,
	resetTursoReadOnlyGroupAuthToken,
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
		resetTursoDatabaseReadiness();
		process.env = { ...originalEnv };
		process.env.TURSO_API_TOKEN = "test-token";
		process.env.TURSO_GROUP_AUTH_TOKEN = "group-token";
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
				if (method === "POST" && url.endsWith("/v2/pipeline")) {
					return makeResponse(200, "{}");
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

describe("new database readiness", () => {
	const originalEnv = { ...process.env };
	const originalFetch = global.fetch;
	const probeUrl = "https://ploy-new-test-org.turso.io/v2/pipeline";

	function makeResponse(status: number, body = ""): Response {
		return {
			status,
			ok: status >= 200 && status < 300,
			text: async () => body,
		} as unknown as Response;
	}

	/**
	 * The Turso API for a database that does not exist yet. Once created, its
	 * hostname answers the probes in `probeStatuses` in order (the last one
	 * repeats), like a database Turso is still routing.
	 */
	function mockTurso(options: { exists?: boolean; probeStatuses: number[] }) {
		const events: string[] = [];
		let probes = 0;
		const fetchMock = vi.fn(
			async (input: string | URL, init?: RequestInit): Promise<Response> => {
				const url = typeof input === "string" ? input : input.toString();
				const method = init?.method ?? "GET";
				if (method === "GET" && url.includes("/databases/")) {
					return makeResponse(options.exists ? 200 : 404, "{}");
				}
				if (method === "GET" && url.includes("/groups/")) {
					return makeResponse(200, "{}");
				}
				if (method === "POST" && url.endsWith("/databases")) {
					events.push("create");
					return makeResponse(200, "{}");
				}
				if (method === "POST" && url === probeUrl) {
					const status =
						options.probeStatuses[
							Math.min(probes++, options.probeStatuses.length - 1)
						];
					events.push(`probe ${status}`);
					expect(JSON.parse(String(init?.body))).toEqual({
						requests: [
							{ type: "execute", stmt: { sql: "SELECT 1" } },
							{ type: "close" },
						],
					});
					return makeResponse(status, "{}");
				}
				throw new Error(`Unexpected request: ${method} ${url}`);
			},
		);
		global.fetch = fetchMock as unknown as typeof fetch;
		return events;
	}

	beforeEach(() => {
		resetTursoDatabaseReadiness();
		vi.useFakeTimers();
		process.env = { ...originalEnv };
		process.env.TURSO_API_TOKEN = "test-token";
		process.env.TURSO_GROUP_AUTH_TOKEN = "group-token";
		process.env.TURSO_ORGANIZATION = "test-org";
		process.env.TURSO_PRIMARY_LOCATION = "ord";
	});

	afterEach(() => {
		global.fetch = originalFetch;
		process.env = { ...originalEnv };
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("returns only once a just-created database answers queries", async () => {
		// Turso Cloud answers 404 on a new database's hostname until it routes
		// it; the first deploy's migration used to hit exactly that window.
		const events = mockTurso({ probeStatuses: [404, 404, 200] });

		const ensured = ensureTursoDatabase({ name: "ploy-new" });
		const assertion = expect(ensured).resolves.toBeUndefined();
		await vi.runAllTimersAsync();
		await assertion;

		expect(events).toEqual(["create", "probe 404", "probe 404", "probe 200"]);
	});

	it("waits for an existing database once per process", async () => {
		// Another process may have created it moments ago, or the request that
		// created it may have died before the database answered.
		const events = mockTurso({ exists: true, probeStatuses: [404, 200] });

		const ensured = ensureTursoDatabase({ name: "ploy-new" });
		const assertion = expect(ensured).resolves.toBeUndefined();
		await vi.runAllTimersAsync();
		await assertion;
		await ensureTursoDatabase({ name: "ploy-new" });

		expect(events).toEqual(["probe 404", "probe 200"]);
	});

	it("shares one wait between concurrent first queries", async () => {
		const events = mockTurso({ probeStatuses: [404, 200] });

		const first = ensureTursoDatabase({ name: "ploy-new" });
		const second = ensureTursoDatabase({ name: "ploy-new" });
		const assertion = expect(Promise.all([first, second])).resolves.toEqual([
			undefined,
			undefined,
		]);
		await vi.runAllTimersAsync();
		await assertion;

		expect(events).toEqual(["create", "probe 404", "probe 200"]);
	});

	it("needs the group token before creating a database", async () => {
		const events = mockTurso({ probeStatuses: [200] });
		delete process.env.TURSO_GROUP_AUTH_TOKEN;

		await expect(ensureTursoDatabase({ name: "ploy-new" })).rejects.toThrow(
			"TURSO_GROUP_AUTH_TOKEN",
		);

		expect(events).toEqual([]);
	});

	it("fails with a clear error when the database never becomes reachable", async () => {
		const events = mockTurso({ probeStatuses: [404] });

		const ensured = ensureTursoDatabase({
			name: "ploy-new",
			readiness: { timeoutMs: 5_000 },
		});
		const assertion = expect(ensured).rejects.toThrow(
			"Turso database ploy-new was created but did not become reachable within 5s (last probe: HTTP 404)",
		);
		await vi.runAllTimersAsync();
		await assertion;

		const probes = events.filter((event) => event.startsWith("probe"));
		expect(probes.length).toBeGreaterThan(1);
		expect(probes.length).toBeLessThan(10);
	});

	it("fails fast when the probe is rejected for another reason", async () => {
		const events = mockTurso({ probeStatuses: [401] });

		await expect(ensureTursoDatabase({ name: "ploy-new" })).rejects.toThrow(
			"Turso database ploy-new rejected its readiness probe: 401",
		);

		expect(events).toEqual(["create", "probe 401"]);
	});

	it("retries probes that fail before reaching the database", async () => {
		const events = mockTurso({ probeStatuses: [200] });
		const fetchMock = global.fetch as unknown as Mock<typeof fetch>;
		const respond = fetchMock.getMockImplementation()!;
		let failedOnce = false;
		fetchMock.mockImplementation(async (input, init) => {
			if (String(input) === probeUrl && !failedOnce) {
				failedOnce = true;
				throw new TypeError("fetch failed");
			}
			return await respond(input, init);
		});

		const ensured = ensureTursoDatabase({ name: "ploy-new" });
		const assertion = expect(ensured).resolves.toBeUndefined();
		await vi.runAllTimersAsync();
		await assertion;

		expect(events).toEqual(["create", "probe 200"]);
	});
});

describe("getTursoReadOnlyGroupAuthToken", () => {
	const originalEnv = { ...process.env };
	const originalFetch = global.fetch;

	beforeEach(() => {
		resetTursoReadOnlyGroupAuthToken();
		process.env = { ...originalEnv };
		process.env.TURSO_API_TOKEN = "test-token";
		process.env.TURSO_GROUP_AUTH_TOKEN = "group-token";
		process.env.TURSO_ORGANIZATION = "test-org";
		process.env.TURSO_GROUP_NAME = "tenants";
	});

	afterEach(() => {
		global.fetch = originalFetch;
		process.env = { ...originalEnv };
		vi.restoreAllMocks();
	});

	it("mints a read-only group token and reuses it", async () => {
		const fetchMock = vi.fn(
			async (_input: string | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ jwt: "read-only-jwt" }), {
					status: 200,
				}),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		await expect(getTursoReadOnlyGroupAuthToken(0)).resolves.toBe(
			"read-only-jwt",
		);
		await expect(getTursoReadOnlyGroupAuthToken(1_000)).resolves.toBe(
			"read-only-jwt",
		);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(String(url)).toBe(
			"https://api.turso.tech/v1/organizations/test-org/groups/tenants/auth/tokens?expiration=1d&authorization=read-only",
		);
		expect(init?.method).toBe("POST");
	});

	it("mints a new token before the old one expires", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ jwt: `jwt-${String(Math.random())}` }), {
					status: 200,
				}),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		const first = await getTursoReadOnlyGroupAuthToken(0);
		const second = await getTursoReadOnlyGroupAuthToken(21 * 60 * 60 * 1000);

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(second).not.toBe(first);
	});

	it("throws instead of falling back when minting fails, and retries next time", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("nope", { status: 500 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ jwt: "read-only-jwt" }), { status: 200 }),
			);
		global.fetch = fetchMock as unknown as typeof fetch;

		await expect(getTursoReadOnlyGroupAuthToken(0)).rejects.toThrow(
			/Turso API request failed/,
		);
		await expect(getTursoReadOnlyGroupAuthToken(0)).rejects.toThrow(
			"Turso did not return a read-only group token",
		);
		await expect(getTursoReadOnlyGroupAuthToken(0)).resolves.toBe(
			"read-only-jwt",
		);
	});
});
