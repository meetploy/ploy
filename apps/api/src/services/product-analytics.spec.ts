import { createHash } from "node:crypto";

import { describe, expect, test, beforeEach, vi } from "vitest";

import { db } from "@meetploy/db";

import {
	configInputSchema,
	hashAnalyticsKey,
	incomingBatchSchema,
	normalizeEvent,
	publicConfig,
	validateKeyOrigin,
	assertImmutableAnalyticsSchemas,
} from "./product-analytics-validation.js";
import {
	analyticsRateLimit,
	ingestProductAnalytics,
	postgresAnalyticsStore,
	readAnalyticsEvents,
} from "./product-analytics.js";

const now = new Date("2026-11-01T12:00:00.000Z");
const event = {
	id: "b4be7370-7bc5-4528-b54e-1b78121bd9aa",
	name: "checkout.completed",
	timestamp: now.toISOString(),
	anonymousId: "anonymous-fixture",
	properties: { plan: "starter", amount: 12, trial: false },
};
const batch = { version: 1, consent: true, events: [event] };

function parseEvent(extra: Record<string, unknown> = {}) {
	return incomingBatchSchema.parse({
		...batch,
		events: [{ ...event, ...extra }],
	}).events[0];
}

function config(extra: Partial<Parameters<typeof normalizeEvent>[1]> = {}) {
	return {
		projectId: "project-fixture",
		enabled: true,
		authIdentityEnabled: false,
		allowedOrigins: ["https://app.example.com"],
		eventSchemas: [
			{
				name: event.name,
				version: 1,
				properties: {
					plan: { type: "string" as const },
					amount: { type: "number" as const },
					trial: { type: "boolean" as const },
				},
			},
		],
		monthlyEventLimit: 10000,
		retentionDays: 30,
		pseudonymSecret: "private-project-pseudonym-secret",
		updatedAt: now,
		...extra,
	};
}

function incomingContractTests() {
	test("defaults event version and accepts scalar properties", () => {
		expect(parseEvent()).toMatchObject({ ...event, version: 1 });
	});
	test.each([false, undefined, null, "true"])(
		"requires explicit consent: %s",
		(consent) => {
			expect(incomingBatchSchema.safeParse({ ...batch, consent }).success).toBe(
				false,
			);
		},
	);
	test.each([0, 2, "1", undefined])(
		"rejects unsupported batch version: %s",
		(version) => {
			expect(incomingBatchSchema.safeParse({ ...batch, version }).success).toBe(
				false,
			);
		},
	);
	test("allows twenty events, but not zero or twenty-one", () => {
		for (const count of [0, 20, 21]) {
			expect(
				incomingBatchSchema.safeParse({
					...batch,
					events: Array.from({ length: count }, () => event),
				}).success,
			).toBe(count === 20);
		}
	});
	test.each(["projectId", "organizationId", "userId", "ip", "userAgent"])(
		"rejects batch and event caller claims: %s",
		(claim) => {
			expect(
				incomingBatchSchema.safeParse({ ...batch, [claim]: "forged" }).success,
			).toBe(false);
			expect(
				incomingBatchSchema.safeParse({
					...batch,
					events: [{ ...event, [claim]: "forged" }],
				}).success,
			).toBe(false);
		},
	);
	test.each([
		{ id: "not-a-uuid" },
		{ timestamp: "not-an-iso-date" },
		{ name: "" },
		{ anonymousId: "" },
		{ version: 0 },
		{ version: 1.5 },
		{ properties: { nested: { value: true } } },
		{ properties: { list: [1] } },
		{ context: { ip: "192.0.2.1" } },
		{ context: { userAgent: "private-browser-fingerprint" } },
		{ context: { page: { path: "/", query: "token=secret" } } },
	])("rejects malformed or fingerprinting event data: %j", (extra) => {
		expect(
			incomingBatchSchema.safeParse({
				...batch,
				events: [{ ...event, ...extra }],
			}).success,
		).toBe(false);
	});
	test("caps properties at twenty and strings at 256 characters", () => {
		const properties = Object.fromEntries(
			Array.from({ length: 20 }, (_, index) => [
				`field${index}`,
				"x".repeat(256),
			]),
		);
		expect(() => parseEvent({ properties })).not.toThrow();
		expect(() =>
			parseEvent({ properties: { ...properties, overflow: true } }),
		).toThrow();
		expect(() =>
			parseEvent({ properties: { field: "x".repeat(257) } }),
		).toThrow();
	});
}

function projectPolicyTests() {
	test("hashes keys with SHA-256 rather than retaining raw values", () => {
		const key = "pa_browser_private-fixture";
		expect(hashAnalyticsKey(key)).toBe(
			createHash("sha256").update(key).digest("hex"),
		);
		expect(hashAnalyticsKey(key)).not.toContain(key);
		expect(hashAnalyticsKey(`${key}-other`)).not.toBe(hashAnalyticsKey(key));
	});
	test("public config excludes internal fields and defaults disabled", () => {
		const value = publicConfig(config());
		expect(value).toMatchObject({ enabled: true, retentionDays: 30 });
		expect(value).not.toHaveProperty("pseudonymSecret");
		expect(value).not.toHaveProperty("updatedAt");
		expect(JSON.stringify(value)).not.toContain(
			"private-project-pseudonym-secret",
		);
		expect(publicConfig(undefined)).toMatchObject({
			enabled: false,
			allowedOrigins: [],
			eventSchemas: [],
		});
	});
	test.each([1, 30])("allows supported retention: %s", (retentionDays) => {
		expect(
			configInputSchema.safeParse({ ...publicConfig(config()), retentionDays })
				.success,
		).toBe(true);
	});
	test.each([0, -1, 31, 1.5])(
		"rejects out-of-policy retention: %s",
		(retentionDays) => {
			expect(
				configInputSchema.safeParse({
					...publicConfig(config()),
					retentionDays,
				}).success,
			).toBe(false);
		},
	);
	test.each([1, 50000])(
		"allows supported monthly budget: %s",
		(monthlyEventLimit) => {
			expect(
				configInputSchema.safeParse({
					...publicConfig(config()),
					monthlyEventLimit,
				}).success,
			).toBe(true);
		},
	);
	test.each([0, -1, 50001, 1.5])(
		"rejects out-of-policy monthly budget: %s",
		(monthlyEventLimit) => {
			expect(
				configInputSchema.safeParse({
					...publicConfig(config()),
					monthlyEventLimit,
				}).success,
			).toBe(false);
		},
	);
	test.each([
		"http://app.example.com",
		"https://app.example.com/path",
		"https://app.example.com/",
		"https://app.example.com?token=secret",
		"*",
		"null",
	])("rejects unsafe configured origin: %s", (origin) => {
		expect(
			configInputSchema.safeParse({
				...publicConfig(config()),
				allowedOrigins: [origin],
			}).success,
		).toBe(false);
	});
	test.each([
		"https://app.example.com",
		"http://localhost:3000",
		"http://127.0.0.1:3000",
		"http://[::1]:3000",
	])("allows secure or loopback origin: %s", (origin) => {
		expect(
			configInputSchema.safeParse({
				...publicConfig(config()),
				allowedOrigins: [origin],
			}).success,
		).toBe(true);
	});
	test("rejects duplicate schema registrations and caller-set secrets", () => {
		const input = publicConfig(config());
		expect(
			configInputSchema.safeParse({
				...input,
				eventSchemas: [...input.eventSchemas, ...input.eventSchemas],
			}).success,
		).toBe(false);
		expect(
			configInputSchema.safeParse({
				...input,
				pseudonymSecret: "caller-secret",
			}).success,
		).toBe(false);
	});
}

function originIsolationTests() {
	test("browser key requires an exact allowlisted origin", () => {
		expect(() =>
			validateKeyOrigin(
				"browser",
				"https://app.example.com",
				config().allowedOrigins,
			),
		).not.toThrow();
	});
	test.each([
		undefined,
		"null",
		"https://evil.example.com",
		"https://app.example.com.evil.test",
		"https://app.example.com:444",
		"http://app.example.com",
		"https://app.example.com/",
	])("denies browser origin: %s", (origin) => {
		expect(() =>
			validateKeyOrigin("browser", origin, config().allowedOrigins),
		).toThrow();
	});
	test("empty allowlist never makes browser keys public", () => {
		expect(() =>
			validateKeyOrigin("browser", "https://app.example.com", []),
		).toThrow();
	});
	test("server keys deny even allowlisted browser Origins", () => {
		expect(() => validateKeyOrigin("server", undefined, [])).not.toThrow();
		for (const origin of ["https://app.example.com", "null", ""]) {
			expect(() =>
				validateKeyOrigin("server", origin, config().allowedOrigins),
			).toThrow();
		}
	});
}

function normalizationTests() {
	test("pins project/source and pseudonymizes anonymous IDs per project and secret", () => {
		const normalized = normalizeEvent(parseEvent(), config(), "browser", now);
		expect(normalized).toMatchObject({
			projectId: "project-fixture",
			eventId: event.id,
			source: "browser",
			properties: event.properties,
		});
		expect(normalized.anonymousId).toMatch(/^[a-f0-9]{64}$/);
		expect(normalized.anonymousId).not.toBe(event.anonymousId);
		expect(
			normalizeEvent(parseEvent(), config(), "browser", now).anonymousId,
		).toBe(normalized.anonymousId);
		expect(
			normalizeEvent(
				parseEvent(),
				config({ projectId: "foreign-project" }),
				"browser",
				now,
			).anonymousId,
		).not.toBe(normalized.anonymousId);
		expect(
			normalizeEvent(
				parseEvent(),
				config({ pseudonymSecret: "other-secret" }),
				"server",
				now,
			).anonymousId,
		).not.toBe(normalized.anonymousId);
		expect(normalized).not.toHaveProperty("ip");
		expect(normalized).not.toHaveProperty("userAgent");
	});
	test.each([-86400000, 300000])(
		"accepts exact timestamp boundary %s ms",
		(offset) => {
			expect(() =>
				normalizeEvent(
					parseEvent({
						timestamp: new Date(now.getTime() + offset).toISOString(),
					}),
					config(),
					"server",
					now,
				),
			).not.toThrow();
		},
	);
	test.each([-86400001, 300001])(
		"rejects timestamp beyond boundary %s ms",
		(offset) => {
			expect(() =>
				normalizeEvent(
					parseEvent({
						timestamp: new Date(now.getTime() + offset).toISOString(),
					}),
					config(),
					"server",
					now,
				),
			).toThrow();
		},
	);
	test("expires events from occurrence time rather than delayed receipt", () => {
		const timestamp = new Date(now.getTime() - 3600000).toISOString();
		for (const retentionDays of [1, 30]) {
			const normalized = normalizeEvent(
				parseEvent({ timestamp }),
				config({ retentionDays }),
				"server",
				now,
			);
			expect(normalized.receivedAt).toEqual(now);
			expect(normalized.expiresAt.getTime()).toBe(
				new Date(timestamp).getTime() + retentionDays * 86400000,
			);
		}
	});
	test.each([
		{ name: "unregistered" },
		{ version: 2 },
		{ properties: { plan: 123 } },
		{ properties: { plan: "starter", unknown: true } },
	])("rejects schema mismatch: %j", (extra) => {
		expect(() =>
			normalizeEvent(parseEvent(extra), config(), "browser", now),
		).toThrow();
	});
	test("enforces required registered properties", () => {
		const policy = config({
			eventSchemas: [
				{
					name: event.name,
					version: 1,
					properties: { plan: { type: "string", required: true } },
				},
			],
		});
		expect(() =>
			normalizeEvent(parseEvent({ properties: {} }), policy, "server", now),
		).toThrow();
		expect(() =>
			normalizeEvent(
				parseEvent({ properties: { plan: "starter" } }),
				policy,
				"server",
				now,
			),
		).not.toThrow();
	});
	test.each([
		"email",
		"password",
		"apiToken",
		"authorization",
		"cookie",
		"phone",
		"address",
		"ipAddress",
		"userAgent",
		"userId",
		"sessionId",
		"creditCard",
		"ssn",
	])("redacts sensitive registered property: %s", (name) => {
		const policy = config({
			eventSchemas: [
				{
					name: event.name,
					version: 1,
					properties: { [name]: { type: "string" } },
				},
			],
		});
		expect(
			normalizeEvent(
				parseEvent({ properties: { [name]: "private-value" } }),
				policy,
				"server",
				now,
			).properties,
		).toEqual({});
	});
	test.each([
		"person@example.com",
		"https://example.com?token=private",
		"192.0.2.1",
		"4111111111111111",
		"private\nvalue",
	])("redacts identifying values in innocuous fields: %s", (value) => {
		expect(
			normalizeEvent(
				parseEvent({ properties: { plan: value } }),
				config(),
				"browser",
				now,
			).properties,
		).toEqual({});
	});
	test("honors explicit property redaction", () => {
		const policy = config({
			eventSchemas: [
				{
					name: event.name,
					version: 1,
					properties: { plan: { type: "string", redact: true } },
				},
			],
		});
		expect(
			normalizeEvent(
				parseEvent({ properties: { plan: "private-plan" } }),
				policy,
				"browser",
				now,
			).properties,
		).toEqual({});
	});
	test("keeps only sanitized page, campaign, country and coarse device dimensions", () => {
		const normalized = normalizeEvent(
			parseEvent({
				context: {
					page: {
						path: "/pricing?email=person@example.com#token",
						referrer:
							"https://search.example.com/private?q=person@example.com#secret",
					},
					campaign: {
						source: " Newsletter ",
						medium: "email",
						campaign: "launch",
						term: "person@example.com",
						content: "https://private.example.com?token=secret",
					},
					country: "de",
					device: "mobile",
				},
			}),
			config(),
			"browser",
			now,
		);
		expect(normalized.dimensions).toEqual({
			path: "/pricing",
			referrer: "search.example.com",
			utm_source: "newsletter",
			utm_medium: "email",
			utm_campaign: "launch",
			country: "DE",
			device: "mobile",
		});
		expect(JSON.stringify(normalized)).not.toContain("person@example.com");
	});
	test.each([
		"/users/person@example.com",
		"/users/12345",
		"/users/person%40example.com",
	])("redacts identifying path segments: %s", (path) => {
		expect(
			normalizeEvent(
				parseEvent({ context: { page: { path } } }),
				config(),
				"browser",
				now,
			).dimensions.path,
		).toBe("/users/:redacted");
	});
	test("discards external page URLs and authenticated referrers", () => {
		expect(
			normalizeEvent(
				parseEvent({
					context: {
						page: {
							path: "https://evil.example.com/private",
							referrer: "https://person:password@example.com/private",
						},
					},
				}),
				config(),
				"browser",
				now,
			).dimensions,
		).toEqual({});
	});
	test.each([
		"/checkout?token=secret",
		"checkout#private-fragment",
		"Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
	])(
		"drops relative URL query/fragment and raw user-agent scalar values: %s",
		(value) => {
			expect(
				normalizeEvent(
					parseEvent({ properties: { plan: value } }),
					config(),
					"browser",
					now,
				).properties,
			).toEqual({});
		},
	);
	test.each(["user_agent", "user_id", "session_id", "ip_address", "ip"])(
		"normalizes sensitive property names before redacting: %s",
		(name) => {
			const numeric = name === "ip_address" || name === "ip";
			const policy = config({
				eventSchemas: [
					{
						name: event.name,
						version: 1,
						properties: { [name]: { type: numeric ? "number" : "string" } },
					},
				],
			});
			const properties = {
				[name]: numeric ? 3232235777 : "private-identifier",
			};
			expect(
				normalizeEvent(parseEvent({ properties }), policy, "browser", now)
					.properties,
			).toEqual({});
		},
	);
}

describe("product analytics incoming contract", incomingContractTests);
describe("product analytics project policy", projectPolicyTests);
describe("product analytics key origin isolation", originIsolationTests);
describe("product analytics normalization", normalizationTests);

const mocks = vi.hoisted(() => {
	const key = vi.fn(),
		validKey = vi.fn(),
		config = vi.fn(),
		project = vi.fn(),
		budget = vi.fn(),
		read = vi.fn(),
		evalRedis = vi.fn(),
		execute = vi.fn(),
		eventValues = vi.fn(),
		budgetValues = vi.fn(),
		inserted = vi.fn(),
		updated = vi.fn();
	const snapshotExecute = vi.fn();
	const snapshotTx = {
		execute: snapshotExecute,
		query: { productAnalyticsEvent: { findMany: read } },
	};
	const transaction = vi.fn(
		async (run: (tx: typeof snapshotTx) => Promise<unknown>) =>
			await run(snapshotTx),
	);
	const tx = {
		execute,
		query: {
			productAnalyticsKey: { findFirst: validKey },
			productAnalyticsConfig: { findFirst: config },
			project: { findFirst: project },
			productAnalyticsBudget: { findFirst: budget },
			productAnalyticsDeletedEvent: { findMany: async () => [] },
		},
		insert: vi.fn((table: { table: string }) => ({
			values: table.table === "event" ? eventValues : budgetValues,
		})),
		update: vi.fn(() => ({ set: updated })),
	};
	return {
		snapshotExecute,
		transaction,
		key,
		validKey,
		config,
		project,
		budget,
		read,
		evalRedis,
		execute,
		eventValues,
		budgetValues,
		inserted,
		updated,
		tx,
	};
});
vi.mock("@meetploy/cache", () => ({
	redisClient: { eval: mocks.evalRedis },
	getSWRCache: (_key: string, load: () => Promise<unknown>) => load(),
	invalidateSWRCache: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			productAnalyticsKey: { findFirst: mocks.key },
			productAnalyticsConfig: { findFirst: mocks.config },
			productAnalyticsEvent: { findMany: mocks.read },
		},
	},
	productAnalyticsConfig: { table: "config", projectId: "config.project_id" },
	productAnalyticsKey: { table: "key" },
	productAnalyticsEvent: { table: "event", eventId: "event.event_id" },
	productAnalyticsBudget: {
		table: "budget",
		projectId: "budget.project_id",
		month: "budget.month",
	},
	ProjectStatus: { DELETED: "deleted" },
	sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
		strings,
		values,
	}),
	withStatementTimeout: (
		_timeout: number,
		run: (tx: typeof mocks.tx) => Promise<unknown>,
	) => run(mocks.tx),
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.key.mockResolvedValue({
		id: "key-fixture",
		projectId: "project-fixture",
		kind: "browser",
	});
	mocks.validKey.mockResolvedValue({
		id: "key-fixture",
		projectId: "project-fixture",
		kind: "browser",
	});
	mocks.config.mockResolvedValue(config());
	mocks.project.mockResolvedValue({
		id: "project-fixture",
		requestLogs: "full",
	});
	mocks.budget.mockResolvedValue({ events: 0 });
	mocks.evalRedis.mockResolvedValue(1);
	mocks.execute.mockResolvedValue({ rowCount: 0 });
	mocks.inserted.mockResolvedValue([{ eventId: event.id }]);
	mocks.eventValues.mockReturnValue({
		onConflictDoNothing: () => ({ returning: mocks.inserted }),
	});
	mocks.budgetValues.mockReturnValue({
		onConflictDoNothing: async () => undefined,
	});
	mocks.updated.mockReturnValue({ where: async () => undefined });
	mocks.read.mockResolvedValue([]);
});

function ingestionServiceTests() {
	const ingest = (
		body: unknown = batch,
		origin: string | undefined = "https://app.example.com",
	) => ingestProductAnalytics("private-publish-key", origin, body, now);
	test("stores only the publish key tenant with hashed credentials and normalized properties", async () => {
		expect(await ingest()).toEqual({ accepted: 1, duplicates: 0 });
		expect(mocks.key).toHaveBeenCalledWith({
			where: {
				keyHash: hashAnalyticsKey("private-publish-key"),
				revokedAt: { isNull: true },
			},
			extras: { off: expect.any(Function) },
		});
		expect(mocks.config).toHaveBeenCalledWith({
			where: { projectId: "project-fixture" },
		});
		expect(mocks.eventValues).toHaveBeenCalledWith([
			expect.objectContaining({
				projectId: "project-fixture",
				eventId: event.id,
				source: "browser",
			}),
		]);
		expect(mocks.validKey).toHaveBeenCalledWith({
			where: { id: "key-fixture", revokedAt: { isNull: true } },
		});
	});
	test("rejects missing opt-in before any database or Redis admission", async () => {
		await expect(ingest({ ...batch, consent: false })).rejects.toMatchObject({
			status: 400,
		});
		expect(mocks.key).not.toHaveBeenCalled();
		expect(mocks.evalRedis).not.toHaveBeenCalled();
	});
	test("rejects revoked or unknown keys", async () => {
		mocks.key.mockResolvedValue(undefined);
		await expect(ingest()).rejects.toMatchObject({ status: 401 });
		expect(mocks.tx.insert).not.toHaveBeenCalled();
	});
	test.each(["revoked", "disabled", "missing-config", "deleted-project"])(
		"rechecks transactional collection capability: %s",
		async (reason) => {
			if (reason === "revoked") {
				mocks.validKey.mockResolvedValue(undefined);
			}
			if (reason === "disabled") {
				mocks.config.mockResolvedValue({ ...config(), enabled: false });
			}
			if (reason === "missing-config") {
				mocks.config.mockResolvedValue(undefined);
			}
			if (reason === "deleted-project") {
				mocks.project.mockResolvedValue(undefined);
			}
			await expect(ingest()).rejects.toMatchObject({ status: 403 });
			expect(mocks.eventValues).not.toHaveBeenCalled();
		},
	);
	test("origin denial never writes events", async () => {
		await expect(
			ingest(batch, "https://evil.example.com"),
		).rejects.toMatchObject({ status: 403 });
		expect(mocks.eventValues).not.toHaveBeenCalled();
	});
	test("rejects events already outside shortened project retention", async () => {
		mocks.config.mockResolvedValue(config({ retentionDays: 1 }));
		await expect(
			ingest({
				...batch,
				events: [
					{
						...event,
						timestamp: new Date(now.getTime() - 86400000).toISOString(),
					},
				],
			}),
		).rejects.toMatchObject({ status: 400 });
		expect(mocks.eventValues).not.toHaveBeenCalled();
	});
	test("validates the entire batch before event persistence", async () => {
		await expect(
			ingest({ ...batch, events: [event, { ...event, name: "unregistered" }] }),
		).rejects.toMatchObject({ status: 400 });
		expect(mocks.eventValues).not.toHaveBeenCalled();
	});
	test("deduplicated retries do not consume monthly budget", async () => {
		mocks.budget.mockResolvedValue({ events: 10000 });
		mocks.inserted.mockResolvedValue([]);
		expect(await ingest()).toEqual({ accepted: 0, duplicates: 1 });
		expect(mocks.updated).toHaveBeenCalledWith({ events: 10000 });
	});
	test("rejects monthly quota overflow without updating budget", async () => {
		mocks.budget.mockResolvedValue({ events: 10000 });
		await expect(ingest()).rejects.toMatchObject({ status: 429 });
		expect(mocks.updated).not.toHaveBeenCalled();
	});
	test("fails closed when a budget cannot be loaded", async () => {
		mocks.budget.mockResolvedValue(undefined);
		await expect(ingest()).rejects.toMatchObject({ status: 503 });
		expect(mocks.eventValues).not.toHaveBeenCalled();
	});
	test("fails closed on Redis outage", async () => {
		mocks.evalRedis.mockRejectedValueOnce(new Error("Redis unavailable"));
		await expect(ingest()).rejects.toMatchObject({ status: 503 });
		expect(mocks.eventValues).not.toHaveBeenCalled();
	});
	test("denies dimensions beyond the tenant cardinality cap", async () => {
		mocks.evalRedis.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
		await expect(
			ingest({
				...batch,
				events: [{ ...event, context: { campaign: { source: "newsletter" } } }],
			}),
		).rejects.toMatchObject({ status: 429 });
		expect(mocks.eventValues).not.toHaveBeenCalled();
	});
	test("concurrent duplicate deliveries use one tenant advisory lock and count only unique committed rows", async () => {
		mocks.inserted
			.mockResolvedValueOnce([{ eventId: event.id }])
			.mockResolvedValueOnce([]);
		const results = await Promise.all([ingest(), ingest()]);
		expect(results.reduce((count, result) => count + result.accepted, 0)).toBe(
			1,
		);
		expect(
			results.reduce((count, result) => count + result.duplicates, 0),
		).toBe(1);
		expect(mocks.execute).toHaveBeenCalledTimes(2);
		for (const [statement] of mocks.execute.mock.calls) {
			expect(statement.strings.join("")).toContain("pg_advisory_xact_lock");
			expect(statement.values).toEqual(["product-analytics:project-fixture"]);
		}
		expect(mocks.execute.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.validKey.mock.invocationCallOrder[0],
		);
		expect(mocks.execute.mock.invocationCallOrder[1]).toBeLessThan(
			mocks.validKey.mock.invocationCallOrder[1],
		);
	});
	test("a key revoked while waiting for the tenant lock is rechecked and denied", async () => {
		mocks.validKey
			.mockResolvedValueOnce({ id: "key-fixture" })
			.mockResolvedValueOnce(undefined);
		const results = await Promise.allSettled([ingest(), ingest()]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(results.filter((result) => result.status === "rejected")).toEqual([
			expect.objectContaining({
				reason: expect.objectContaining({ status: 403 }),
			}),
		]);
		expect(mocks.eventValues).toHaveBeenCalledTimes(1);
	});
}

function queryServiceTests() {
	test("Postgres reads pin tenant, live retention and half-open time window with a hard row bound", async () => {
		const start = new Date(now.getTime() - 3600000);
		await postgresAnalyticsStore.read("project-fixture", start, now, now);
		expect(mocks.read).toHaveBeenCalledWith({
			where: {
				projectId: "project-fixture",
				occurredAt: { gte: start, lt: now },
				expiresAt: { gt: now },
			},
			orderBy: { occurredAt: "asc", eventId: "asc" },
			limit: 50001,
		});
	});
	test("Postgres adapter refuses silently truncated query results", async () => {
		mocks.read.mockResolvedValue(Array.from({ length: 50001 }, () => ({})));
		await expect(
			postgresAnalyticsStore.read("project-fixture", now, now, now),
		).rejects.toMatchObject({ status: 413 });
	});
	test("reads clamp the lower bound to project retention", async () => {
		mocks.config.mockResolvedValue(config({ retentionDays: 1 }));
		const read = vi.fn().mockResolvedValue([]);
		await readAnalyticsEvents(
			"project-fixture",
			new Date(now.getTime() - 7 * 86400000),
			now,
			now,
			{ read },
		);
		expect(read).toHaveBeenCalledWith(
			"project-fixture",
			new Date(now.getTime() - 86400000),
			now,
			now,
		);
	});
	test.each([
		[new Date("invalid"), now],
		[now, now],
		[now, new Date(now.getTime() - 1)],
		[new Date(now.getTime() - 31 * 86400000), now],
		[now, new Date(now.getTime() + 300001)],
	])("rejects invalid or over-broad time ranges: %s %s", async (start, end) => {
		const read = vi.fn();
		await expect(
			readAnalyticsEvents("project-fixture", start, end, now, { read }),
		).rejects.toMatchObject({ status: 400 });
		expect(read).not.toHaveBeenCalled();
	});
	test.each([121, "not-a-number"])(
		"rate admission rejects invalid or excessive counters: %s",
		async (count) => {
			mocks.evalRedis.mockResolvedValue(count);
			await expect(
				analyticsRateLimit("ingest:project-fixture", 120, 20, now),
			).rejects.toMatchObject({ status: 429 });
		},
	);
	test("rate admission keys are tenant and minute scoped and weighted by batch size", async () => {
		await analyticsRateLimit("ingest:project-fixture", 120, 20, now);
		expect(mocks.evalRedis).toHaveBeenCalledWith(
			expect.any(String),
			1,
			`product-analytics:rate:ingest:project-fixture:${Math.floor(now.getTime() / 60000)}`,
			20,
		);
	});
	test("a hanging Redis admission call fails closed at its deadline", async () => {
		vi.useFakeTimers();
		try {
			mocks.evalRedis.mockImplementationOnce(
				() => new Promise(() => undefined),
			);
			const rejected = expect(
				analyticsRateLimit("ingest:project-fixture", 120, 1, now),
			).rejects.toMatchObject({ status: 503 });
			await vi.advanceTimersByTimeAsync(1001);
			await rejected;
		} finally {
			vi.useRealTimers();
		}
	});
}

describe("product analytics ingestion service security", ingestionServiceTests);
describe("product analytics bounded query service", queryServiceTests);

function immutableSchemaTests() {
	const previous: Parameters<typeof assertImmutableAnalyticsSchemas>[0] = [
		{
			name: "page.viewed",
			version: 1,
			properties: { plan: { type: "string" }, amount: { type: "number" } },
		},
		{ name: "checkout.completed", version: 1, properties: {} },
	];
	test.each(["type", "required", "redact", "added", "removed"])(
		"rejects same-version property shape changes with 409: %s",
		(change) => {
			const next = structuredClone(previous);
			if (change === "type") {
				next[0].properties.plan.type = "number";
			}
			if (change === "required") {
				next[0].properties.plan.required = true;
			}
			if (change === "redact") {
				next[0].properties.plan.redact = true;
			}
			if (change === "added") {
				next[0].properties.extra = { type: "boolean" };
			}
			if (change === "removed") {
				delete next[0].properties.plan;
			}
			try {
				assertImmutableAnalyticsSchemas(previous, next);
				expect.fail("Existing registered event versions must be immutable");
			} catch (error) {
				expect(error).toMatchObject({ status: 409 });
			}
		},
	);
	test("rejects removal or replacement of an existing event version", () => {
		for (const next of [
			previous.slice(1),
			previous.map((schema) => ({ ...schema, version: 2 })),
		]) {
			expect(() => assertImmutableAnalyticsSchemas(previous, next)).toThrow(
				expect.objectContaining({ status: 409 }),
			);
		}
	});
	test("allows registering a new version while preserving the old version", () => {
		expect(() =>
			assertImmutableAnalyticsSchemas(previous, [
				...previous,
				{
					name: "page.viewed",
					version: 2,
					properties: { plan: { type: "number", required: true } },
				},
			]),
		).not.toThrow();
	});
	test("schema/property reordering and explicit false defaults are equivalent", () => {
		const next = [...previous].reverse().map((schema) => ({
			...schema,
			properties: Object.fromEntries(
				Object.entries(schema.properties)
					.reverse()
					.map(([name, rule]) => [
						name,
						{ ...rule, required: false, redact: false },
					]),
			),
		}));
		expect(() => assertImmutableAnalyticsSchemas(previous, next)).not.toThrow();
	});
}

describe(
	"product analytics immutable registered schemas",
	immutableSchemaTests,
);

Object.assign(db, { transaction: mocks.transaction });
beforeEach(() => {
	mocks.snapshotExecute.mockImplementation(
		async (statement: { strings: TemplateStringsArray; values: unknown[] }) => {
			if (!statement.strings.join("").includes('AS "eventCount"')) {
				return { rows: [] };
			}
			const rows: unknown[] =
				(await mocks.read.getMockImplementation()?.()) ?? [];
			return { rows: [{ eventCount: String(rows.length), eventBytes: "0" }] };
		},
	);
});
function snapshotAdmissionTests() {
	function admission(eventCount: unknown, eventBytes: unknown) {
		mocks.snapshotExecute
			.mockResolvedValueOnce({ rows: [] })
			.mockResolvedValueOnce({ rows: [{ eventCount, eventBytes }] });
	}
	test("query admission and rows share a read-only repeatable-read snapshot with a statement timeout", async () => {
		await postgresAnalyticsStore.read("project-fixture", now, now, now);
		expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "repeatable read",
			accessMode: "read only",
		});
		expect(mocks.snapshotExecute.mock.calls[0][0].strings.join("")).toContain(
			"set_config('statement_timeout', '2500', true)",
		);
		expect(mocks.snapshotExecute.mock.invocationCallOrder[1]).toBeLessThan(
			mocks.read.mock.invocationCallOrder[0],
		);
	});
	test("aggregate SQL binds tenant and ISO timestamps, never raw Dates", async () => {
		const start = new Date(now.getTime() - 3600000);
		await postgresAnalyticsStore.read("project-fixture", start, now, now);
		const [statement] = mocks.snapshotExecute.mock.calls[1];
		const query = statement.strings.join("");
		for (const clause of [
			"WHERE project_id = ",
			"AND occurred_at >= ",
			"AND occurred_at < ",
			"AND expires_at > ",
			"octet_length(properties::text)",
			"octet_length(dimensions::text) + 512",
		]) {
			expect(query).toContain(clause);
		}
		expect(statement.values.slice(1)).toEqual([
			"project-fixture",
			start.toISOString(),
			now.toISOString(),
			now.toISOString(),
		]);
		expect(
			statement.values.some((value: unknown) => value instanceof Date),
		).toBe(false);
	});
	test.each([
		{ count: "50001", bytes: "0" },
		{ count: "1", bytes: String(16 * 1024 * 1024 + 1) },
	])(
		"rejects row/byte overflow before loading event bodies: %j",
		async ({ count, bytes }) => {
			admission(count, bytes);
			await expect(
				postgresAnalyticsStore.read("project-fixture", now, now, now),
			).rejects.toMatchObject({ status: 413 });
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test.each([
		{ count: "NaN", bytes: "0" },
		{ count: "Infinity", bytes: "0" },
		{ count: "0", bytes: "NaN" },
		{ count: "0", bytes: "Infinity" },
		{ count: "-1", bytes: "0" },
		{ count: "0", bytes: "-1" },
		{ count: "1.5", bytes: "0" },
		{ count: "0", bytes: "1.5" },
		{ count: "9007199254740992", bytes: "0" },
		{ count: "0", bytes: "9007199254740992" },
	])(
		"fails closed on invalid/nonfinite/unsafe aggregate counters: %j",
		async ({ count, bytes }) => {
			admission(count, bytes);
			await expect(
				postgresAnalyticsStore.read("project-fixture", now, now, now),
			).rejects.toMatchObject({ status: 503 });
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test("missing aggregate result is unavailable rather than empty successful history", async () => {
		mocks.snapshotExecute
			.mockResolvedValueOnce({ rows: [] })
			.mockResolvedValueOnce({ rows: [] });
		await expect(
			postgresAnalyticsStore.read("project-fixture", now, now, now),
		).rejects.toMatchObject({ status: 503 });
		expect(mocks.read).not.toHaveBeenCalled();
	});
	test("exact 16 MiB admission budget is inclusive", async () => {
		const rows = [{}];
		mocks.read.mockResolvedValue(rows);
		admission("1", String(16 * 1024 * 1024));
		expect(
			await postgresAnalyticsStore.read("project-fixture", now, now, now),
		).toBe(rows);
	});
	test.each([
		{ count: 1, rows: 0 },
		{ count: 0, rows: 1 },
	])(
		"rejects row-count mismatch instead of reporting exact partial results: %j",
		async ({ count, rows }) => {
			mocks.read.mockResolvedValue(Array.from({ length: rows }, () => ({})));
			admission(String(count), "0");
			await expect(
				postgresAnalyticsStore.read("project-fixture", now, now, now),
			).rejects.toMatchObject({ status: 503 });
		},
	);
}

describe(
	"product analytics snapshot row and byte admission",
	snapshotAdmissionTests,
);

describe("revenue on events", () => {
	const revenue = (amountMinor: number, currency = "USD") => ({
		revenue: { amountMinor, currency },
	});
	test("a server event stores revenue as reserved properties", () => {
		expect(
			normalizeEvent(parseEvent(revenue(1250)), config(), "server", now)
				.properties,
		).toMatchObject({ plan: "starter", $revenue: 1250, $currency: "USD" });
	});
	test("$purchase and $refund need no registered schema", () => {
		expect(
			normalizeEvent(
				parseEvent({ name: "$refund", properties: {}, ...revenue(-500) }),
				config(),
				"server",
				now,
			),
		).toMatchObject({
			name: "$refund",
			properties: { $revenue: -500, $currency: "USD" },
		});
	});
	test("browser keys cannot send revenue", () => {
		expect(() =>
			normalizeEvent(parseEvent(revenue(1250)), config(), "browser", now),
		).toThrow(expect.objectContaining({ status: 403 }));
	});
	test.each([
		[{ name: "$purchase", properties: {} }],
		[{ name: "$refund", properties: {}, ...revenue(500) }],
		[revenue(-500)],
		[{ name: "$identify", identity: { distinctId: "u" }, ...revenue(500) }],
	])("rejects inconsistent revenue %j", (extra) => {
		expect(() =>
			normalizeEvent(parseEvent(extra), config(), "server", now),
		).toThrow(expect.objectContaining({ status: 400 }));
	});
	test.each([
		revenue(12.5),
		revenue(0),
		revenue(1250, "usd"),
		revenue(1250, "ZZZ"),
		revenue(1e13),
		{ revenue: { amountMinor: 1, currency: "USD", reference: "x" } },
	])("rejects malformed revenue %j", (extra) => {
		expect(
			incomingBatchSchema.safeParse({
				...batch,
				events: [{ ...event, ...extra }],
			}).success,
		).toBe(false);
	});
});
