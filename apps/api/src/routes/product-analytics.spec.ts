import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { incomingBatchSchema } from "@/services/product-analytics-validation.js";

import { createAnalyticsClient } from "@meetploy/analytics/client";
import { db } from "@meetploy/db";

import { productAnalyticsQueryRoutes } from "./product-analytics-query.js";
import {
	productAnalyticsIngest,
	productAnalyticsRoutes,
} from "./product-analytics.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => {
	const key = vi.fn(),
		validKey = vi.fn(),
		readConfig = vi.fn(),
		project = vi.fn(),
		txProject = vi.fn(),
		memberships = vi.fn(),
		membership = vi.fn(),
		keys = vi.fn(),
		budget = vi.fn(),
		read = vi.fn(),
		evalRedis = vi.fn(),
		execute = vi.fn(),
		insertValues = vi.fn(),
		updateValues = vi.fn(),
		deleteWhere = vi.fn(),
		returning = vi.fn();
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
			productAnalyticsKey: { findFirst: validKey, findMany: keys },
			productAnalyticsConfig: { findFirst: readConfig },
			project: { findFirst: txProject },
			productAnalyticsBudget: { findFirst: budget },
			projectRequestLogsCleanup: { findFirst: vi.fn() },
			productAnalyticsDeletedEvent: { findMany: async () => [] },
		},
		select: vi.fn(() => ({
			from: () => ({ where: () => ({ for: async () => [await txProject()] }) }),
		})),
		insert: vi.fn(() => ({ values: insertValues })),
		update: vi.fn(() => ({ set: updateValues })),
		delete: vi.fn(() => ({ where: deleteWhere })),
	};
	return {
		snapshotExecute,
		transaction,
		key,
		validKey,
		config: readConfig,
		project,
		txProject,
		memberships,
		membership,
		keys,
		budget,
		read,
		evalRedis,
		execute,
		insertValues,
		updateValues,
		deleteWhere,
		returning,
		tx,
		aliases: vi.fn(async (_query: unknown) => ({
			rows: [] as { anonymousHash: string; personId: string }[],
		})),
		userId: "user-fixture" as string | undefined,
	};
});
vi.mock("@meetploy/cache", () => ({
	redisClient: { eval: mocks.evalRedis },
	getSWRCache: (_key: string, load: () => Promise<unknown>) => load(),
	invalidateSWRCache: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		execute: (query: unknown) => mocks.aliases(query),
		query: {
			productAnalyticsKey: { findFirst: mocks.key, findMany: mocks.keys },
			productAnalyticsConfig: { findFirst: mocks.config },
			productAnalyticsEvent: { findMany: mocks.read },
			project: { findFirst: mocks.project },
			userOrganization: {
				findMany: mocks.memberships,
				findFirst: mocks.membership,
			},
		},
	},
	productAnalyticsConfig: { projectId: "config.project_id" },
	project: { id: "project.id", requestLogs: "project.request_logs" },
	productAnalyticsKey: {
		projectId: "key.project_id",
		id: "key.id",
		kind: "key.kind",
		name: "key.name",
		prefix: "key.prefix",
		createdAt: "key.created_at",
	},
	productAnalyticsEvent: { eventId: "event.event_id" },
	productAnalyticsAlias: { anonymousHash: "alias.anonymous_hash" },
	productAnalyticsPerson: { id: "person.id" },
	productAnalyticsBudget: {
		projectId: "budget.project_id",
		month: "budget.month",
	},
	ProjectStatus: { DELETED: "deleted" },
	OrganizationStatus: { DELETED: "deleted" },
	OrganizationRole: {
		OWNER: "owner",
		ADMIN: "admin",
		DEVELOPER: "developer",
		VIEWER: "viewer",
	},
	sql: Object.assign(
		(strings: TemplateStringsArray, ...values: unknown[]) => ({
			strings,
			values,
		}),
		{ param: (value: unknown) => value },
	),
	withStatementTimeout: (
		_timeout: number,
		run: (tx: typeof mocks.tx) => Promise<unknown>,
	) => run(mocks.tx),
}));

const token = `pa_pub_${"a".repeat(43)}`;
const config = {
	projectId: "project-fixture",
	enabled: true,
	allowedOrigins: ["https://app.example.com"],
	eventSchemas: [
		{
			name: "page.viewed",
			version: 1,
			properties: { plan: { type: "string" } },
		},
	],
	monthlyEventLimit: 10000,
	retentionDays: 30,
	updatedAt: new Date(0),
	pseudonymSecret: "private-fixture-secret",
};
function batch() {
	return {
		version: 1,
		consent: true,
		events: [
			{
				id: "b4be7370-7bc5-4528-b54e-1b78121bd9aa",
				name: "page.viewed",
				timestamp: new Date().toISOString(),
				anonymousId: "anonymous-fixture",
				properties: { plan: "starter" },
			},
		],
	};
}
function app() {
	const app = new OpenAPIHono<ServerTypes>();
	app.use("*", async (c, next) => {
		if (mocks.userId) {
			c.set("user", { id: mocks.userId } as NonNullable<
				ServerTypes["Variables"]["user"]
			>);
		}
		await next();
	});
	app.route("/v1/product-analytics", productAnalyticsIngest);
	app.route("/v1/projects", productAnalyticsRoutes);
	app.route("/v1/projects", productAnalyticsQueryRoutes);
	return app;
}
async function ingest(
	body: unknown = batch(),
	headers: Record<string, string> = {},
) {
	return await app().request("/v1/product-analytics/ingest", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			Origin: "https://app.example.com",
			...headers,
		},
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}
function manage(method: string, path: string, body?: unknown) {
	return app().request(
		`/v1/projects/project-fixture/product-analytics/${path}`,
		{
			method,
			...(body === undefined
				? {}
				: {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					}),
		},
	);
}
function configInput() {
	const {
		projectId: _projectId,
		pseudonymSecret: _pseudonymSecret,
		updatedAt: _updatedAt,
		...input
	} = config;
	return { ...input, authIdentityEnabled: false };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.userId = "user-fixture";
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
	mocks.config.mockResolvedValue(config);
	mocks.project.mockResolvedValue({
		id: "project-fixture",
		requestLogs: "full",
		organizationId: "org-fixture",
		status: "active",
	});
	mocks.txProject.mockResolvedValue({
		id: "project-fixture",
		requestLogs: "full",
		organizationId: "org-fixture",
		status: "active",
	});
	mocks.memberships.mockResolvedValue([
		{ organization: { id: "org-fixture", status: "active", plan: "free" } },
	]);
	mocks.membership.mockResolvedValue({
		role: "owner",
		organization: { id: "org-fixture", status: "active" },
	});
	mocks.keys.mockResolvedValue([]);
	mocks.budget.mockResolvedValue({ events: 0 });
	mocks.evalRedis.mockResolvedValue(1);
	mocks.execute.mockResolvedValue({ rowCount: 0 });
	mocks.returning.mockResolvedValue([{ eventId: batch().events[0].id }]);
	mocks.insertValues.mockReturnValue({
		onConflictDoNothing: () => ({ returning: mocks.returning }),
		onConflictDoUpdate: async () => undefined,
		returning: mocks.returning,
	});
	mocks.updateValues.mockReturnValue({ where: async () => undefined });
	mocks.deleteWhere.mockResolvedValue(undefined);
	mocks.read.mockResolvedValue([]);
});

function publicIngestTests() {
	test("public ingest does not need a dashboard session and commits before returning 202", async () => {
		mocks.userId = undefined;
		const response = await ingest();
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ accepted: 1, duplicates: 0 });
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
			"https://app.example.com",
		);
		expect(mocks.memberships).not.toHaveBeenCalled();
	});
	test.each([
		"",
		"Bearer wrong",
		"Basic credentials",
		`Bearer pa_pub_${"a".repeat(42)}`,
		`Bearer ${token}extra`,
	])("rejects malformed credentials: %s", async (Authorization) => {
		expect((await ingest(batch(), { Authorization })).status).toBe(401);
		expect(mocks.key).not.toHaveBeenCalled();
	});
	test("unknown/revoked publish key cannot ingest", async () => {
		mocks.key.mockResolvedValue(undefined);
		expect((await ingest()).status).toBe(401);
		expect(mocks.tx.insert).not.toHaveBeenCalled();
	});
	test.each([
		"https://evil.example.com",
		"null",
		"https://app.example.com.evil.test",
	])(
		"does not grant CORS or persistence to forbidden origin: %s",
		async (Origin) => {
			const response = await ingest(batch(), { Origin });
			expect(response.status).toBe(403);
			expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
			expect(mocks.tx.insert).not.toHaveBeenCalled();
		},
	);
	test("server credentials reject Origin-bearing browser requests", async () => {
		mocks.key.mockResolvedValue({
			id: "key-fixture",
			projectId: "project-fixture",
			kind: "server",
		});
		expect(
			(
				await ingest(batch(), {
					Authorization: `Bearer pa_srv_${"a".repeat(43)}`,
				})
			).status,
		).toBe(403);
		expect(mocks.tx.insert).not.toHaveBeenCalled();
	});
	test("disabled collection cannot be bypassed with a valid browser key", async () => {
		mocks.config.mockResolvedValue({ ...config, enabled: false });
		expect((await ingest()).status).toBe(403);
		expect(mocks.tx.insert).not.toHaveBeenCalled();
	});
	test.each(["projectId", "organizationId", "userId", "ip", "userAgent"])(
		"rejects caller scope/identity claims: %s",
		async (claim) => {
			const body = batch();
			expect((await ingest({ ...body, [claim]: "forged" })).status).toBe(400);
			expect(
				(
					await ingest({
						...body,
						events: [{ ...body.events[0], [claim]: "forged" }],
					})
				).status,
			).toBe(400);
			expect(mocks.tx.insert).not.toHaveBeenCalled();
		},
	);
	test("requires explicit consent and rejects 21-event batches", async () => {
		const body = batch();
		expect((await ingest({ ...body, consent: false })).status).toBe(400);
		expect(
			(
				await ingest({
					...body,
					events: Array.from({ length: 21 }, () => body.events[0]),
				})
			).status,
		).toBe(400);
		expect(mocks.key).not.toHaveBeenCalled();
	});
	test("caps actual UTF-8 request bytes at 16 KiB including transfer without Content-Length", async () => {
		const json = JSON.stringify(batch());
		const exact = json + " ".repeat(16384 - Buffer.byteLength(json));
		expect((await ingest(exact)).status).toBe(202);
		mocks.tx.insert.mockClear();
		expect((await ingest(exact + " ")).status).toBe(413);
		expect(mocks.tx.insert).not.toHaveBeenCalled();
	});
	test("does not acknowledge success while transaction commit is pending", async () => {
		let release: (rows: { eventId: string }[]) => void = () => undefined;
		mocks.returning.mockImplementationOnce(
			() =>
				new Promise<{ eventId: string }[]>((resolve) => {
					release = resolve;
				}),
		);
		let settled = false;
		const response = ingest().then((result) => {
			settled = true;
			return result;
		});
		await vi.waitFor(() => expect(mocks.returning).toHaveBeenCalled());
		expect(settled).toBe(false);
		release([{ eventId: batch().events[0].id }]);
		expect((await response).status).toBe(202);
	});
	test("Redis failure closes public admission before key lookup", async () => {
		mocks.evalRedis.mockRejectedValueOnce(new Error("Redis unavailable"));
		expect((await ingest()).status).toBe(503);
		expect(mocks.key).not.toHaveBeenCalled();
	});
	test("counts multi-byte payloads in bytes rather than JavaScript characters", async () => {
		const unicode = JSON.stringify({ ...batch(), padding: "€".repeat(6000) });
		expect(unicode.length).toBeLessThan(16384);
		expect(Buffer.byteLength(unicode)).toBeGreaterThan(16384);
		expect((await ingest(unicode)).status).toBe(413);
	});
	test("does not trust a forged Content-Length to bypass the actual byte cap", async () => {
		const json = JSON.stringify(batch());
		const oversized = json + " ".repeat(16385 - Buffer.byteLength(json));
		expect((await ingest(oversized, { "Content-Length": "1" })).status).toBe(
			413,
		);
		expect(mocks.tx.insert).not.toHaveBeenCalled();
	});
	test("server keys without Origin work while browser keys require Origin", async () => {
		const request = (authorization: string) =>
			app().request("/v1/product-analytics/ingest", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: authorization,
				},
				body: JSON.stringify(batch()),
			});
		expect((await request(`Bearer ${token}`)).status).toBe(403);
		mocks.key.mockResolvedValue({
			id: "key-fixture",
			projectId: "project-fixture",
			kind: "server",
		});
		expect((await request(`Bearer pa_srv_${"a".repeat(43)}`)).status).toBe(202);
	});
	test("bounds streamed chunk totals without Content-Length", async () => {
		const bytes = new TextEncoder().encode(JSON.stringify(batch()));
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.enqueue(new Uint8Array(16385 - bytes.length).fill(32));
				controller.close();
			},
		});
		const request = new Request(
			"http://localhost/v1/product-analytics/ingest",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					Origin: "https://app.example.com",
				},
				body: stream,
				duplex: "half",
			} as RequestInit & { duplex: "half" },
		);
		expect((await app().request(request)).status).toBe(413);
		expect(mocks.key).not.toHaveBeenCalled();
	});
	test("rejects unsupported compressed request bodies before key lookup", async () => {
		expect((await ingest(batch(), { "Content-Encoding": "gzip" })).status).toBe(
			415,
		);
		expect(mocks.key).not.toHaveBeenCalled();
	});
	test("public browser SDK batches conform to the API schema and ingest without adaptation", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const body = incomingBatchSchema.parse(JSON.parse(String(init?.body)));
			expect(body).toMatchObject({
				version: 1,
				consent: true,
				events: [expect.objectContaining({ name: "page.viewed", version: 1 })],
			});
			expect(Buffer.byteLength(String(init?.body))).toBeLessThanOrEqual(16384);
			return await app().request(String(input), {
				...init,
				headers: {
					...Object.fromEntries(new Headers(init?.headers)),
					Origin: "https://app.example.com",
				},
			});
		});
		const client = createAnalyticsClient({
			publicKey: token,
			endpoint: "https://api.example.com/v1/product-analytics/ingest",
			fetch,
		});
		try {
			expect(client.track("page.viewed", { plan: "starter" })).toBe(false);
			client.setConsent(true);
			expect(
				client.track(
					"page.viewed",
					{ plan: "starter" },
					{
						page: { path: "/pricing" },
						campaign: { source: "newsletter" },
						country: "de",
						device: "desktop",
					},
				),
			).toBe(true);
			expect(await client.flush()).toEqual({ sent: 1, dropped: 0, pending: 0 });
			expect(fetch).toHaveBeenCalledTimes(1);
		} finally {
			await client.teardown({ flush: false });
		}
	});
	test.each([
		"Googlebot/2.1",
		"bingbot/2.0",
		"curl/8.0",
		"python-requests/2.32",
		"Twitterbot/1.0",
		"Slackbot-LinkExpanding 1.0",
	])(
		"excludes known browser-key automation before database lookup: %s",
		async (userAgent) => {
			const response = await ingest(batch(), { "User-Agent": userAgent });
			expect(response.status).toBe(403);
			expect(mocks.key).not.toHaveBeenCalled();
			expect(mocks.tx.insert).not.toHaveBeenCalled();
		},
	);
	test.each(["", "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36"])(
		"does not require or persist a browser fingerprint: %s",
		async (userAgent) => {
			expect((await ingest(batch(), { "User-Agent": userAgent })).status).toBe(
				202,
			);
			for (const [value] of mocks.insertValues.mock.calls) {
				expect(JSON.stringify(value)).not.toContain("Chrome/130");
				expect(value).not.toHaveProperty("userAgent");
			}
		},
	);
	test("server SDK automation is not classified as forbidden browser bot traffic", async () => {
		mocks.key.mockResolvedValue({
			id: "key-fixture",
			projectId: "project-fixture",
			kind: "server",
		});
		const response = await app().request("/v1/product-analytics/ingest", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer pa_srv_${"a".repeat(43)}`,
				"User-Agent": "curl/8.0",
			},
			body: JSON.stringify(batch()),
		});
		expect(response.status).toBe(202);
	});
}

const readPaths = [
	"config",
	"keys",
	"events",
	"realtime",
	"export",
	"catalog",
	"overview",
	"dimensions?dimension=country",
	"visits",
	`journey?personId=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
];
const mutations = [
	{ method: "PUT", path: "config", body: configInput() },
	{ method: "DELETE", path: "config", body: { confirmation: "DELETE" } },
	{ method: "POST", path: "keys", body: { kind: "browser", name: "test" } },
	{
		method: "DELETE",
		path: "keys/key-fixture",
		body: { confirmation: "DELETE" },
	},
	{ method: "DELETE", path: "people", body: { confirmation: "DELETE" } },
	{
		method: "DELETE",
		path: `people/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
		body: { confirmation: "DELETE" },
	},
	{
		method: "DELETE",
		path: "events/b4be7370-7bc5-4528-b54e-1b78121bd9aa",
		body: { confirmation: "DELETE" },
	},
	{ method: "DELETE", path: "events", body: bulkDeletion() },
];
function bulkDeletion() {
	return {
		confirmation: "DELETE",
		start: new Date(Date.now() - 86400000).toISOString(),
		end: new Date().toISOString(),
		name: "page.viewed",
		expectedCount: 1,
	};
}
function managementSecurityTests() {
	test.each(readPaths)("requires authentication for %s", async (path) => {
		mocks.userId = undefined;
		expect((await manage("GET", path)).status).toBe(401);
		expect(mocks.config).not.toHaveBeenCalled();
		expect(mocks.read).not.toHaveBeenCalled();
	});
	test.each(readPaths)(
		"verifies project membership before reading %s",
		async (path) => {
			mocks.project.mockResolvedValue(undefined);
			expect((await manage("GET", path)).status).toBe(404);
			expect(mocks.memberships).toHaveBeenCalledWith({
				where: { userId: "user-fixture" },
				with: { organization: true },
			});
			expect(mocks.project).toHaveBeenCalledWith({
				where: {
					id: "project-fixture",
					organizationId: { in: ["org-fixture"] },
				},
			});
			expect(mocks.config).not.toHaveBeenCalled();
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test.each(mutations)(
		"requires session for $method $path",
		async ({ method, path, body }) => {
			mocks.userId = undefined;
			expect((await manage(method, path, body)).status).toBe(401);
			expect(mocks.tx.execute).not.toHaveBeenCalled();
		},
	);
	test.each(mutations)(
		"requires project access before $method $path",
		async ({ method, path, body }) => {
			mocks.project.mockResolvedValue(undefined);
			expect((await manage(method, path, body)).status).toBe(404);
			expect(mocks.membership).not.toHaveBeenCalled();
			expect(mocks.tx.execute).not.toHaveBeenCalled();
		},
	);
	test.each(mutations)(
		"denies developer and viewer for $method $path",
		async ({ method, path, body }) => {
			for (const role of ["developer", "viewer"]) {
				mocks.membership.mockResolvedValue({
					role,
					organization: { id: "org-fixture", status: "active" },
				});
				expect((await manage(method, path, body)).status).toBe(403);
			}
			expect(mocks.membership).toHaveBeenCalledWith({
				where: {
					userId: { eq: "user-fixture" },
					organizationId: { eq: "org-fixture" },
				},
				with: { organization: true },
			});
			expect(mocks.tx.execute).not.toHaveBeenCalled();
		},
	);
	test.each(["owner", "admin"])(
		"allows %s config management without exposing the pseudonym secret",
		async (role) => {
			mocks.membership.mockResolvedValue({
				role,
				organization: { id: "org-fixture", status: "active" },
			});
			const response = await manage("PUT", "config", configInput());
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				...configInput(),
				identifiedUsersEnabled: false,
				correlationEnabled: false,
			});
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		},
	);
	test.each([
		"config",
		"keys/key-fixture",
		"people",
		`people/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
		"events/b4be7370-7bc5-4528-b54e-1b78121bd9aa",
	])("requires exact DELETE confirmation for %s", async (path) => {
		for (const body of [
			{},
			{ confirmation: "delete" },
			{ confirmation: "DELETE", projectId: "forged" },
		]) {
			expect((await manage("DELETE", path, body)).status).toBe(400);
		}
		expect(mocks.tx.execute).not.toHaveBeenCalled();
	});
	test("returns only safe config and key projections", async () => {
		const response = await manage("GET", "config");
		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain("private-fixture-secret");
		expect((await manage("GET", "keys")).status).toBe(200);
		expect(mocks.keys).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { projectId: "project-fixture" },
				columns: {
					id: true,
					kind: true,
					name: true,
					prefix: true,
					createdAt: true,
					revokedAt: true,
				},
			}),
		);
	});
	test.each([
		"events?limit=101",
		"events?offset=5001",
		"export?limit=1001",
		"dimensions?dimension=ip",
		"events?start=not-a-date",
	])("bounds queries before accessing persisted events: %s", async (path) => {
		expect((await manage("GET", path)).status).toBe(400);
		expect(mocks.read).not.toHaveBeenCalled();
	});
	test("bulk event deletion requires DELETE, a time range and an exact positive count", async () => {
		const { expectedCount: _count, ...uncounted } = bulkDeletion();
		const { start: _start, ...unbounded } = bulkDeletion();
		for (const body of [
			{ ...bulkDeletion(), confirmation: "delete" },
			uncounted,
			unbounded,
			{ ...bulkDeletion(), expectedCount: 0 },
			{ ...bulkDeletion(), expectedCount: 50001 },
			{ ...bulkDeletion(), projectId: "forged" },
		]) {
			expect((await manage("DELETE", "events", body)).status).toBe(400);
		}
		expect(mocks.tx.execute).not.toHaveBeenCalled();
	});
}

describe("POST /v1/product-analytics/ingest security", publicIngestTests);
describe("product analytics management authorization", managementSecurityTests);

function queryInputs() {
	const from = new Date(Date.now() - 3 * 86400000).toISOString();
	const to = new Date(Date.now() - 2 * 86400000).toISOString();
	return [
		{
			path: "query/funnel",
			body: {
				from,
				to,
				steps: [{ name: "page.viewed" }],
				conversionWindowMs: 3600000,
			},
		},
		{
			path: "query/retention",
			body: {
				from,
				to,
				entry: { name: "page.viewed" },
				returning: { name: "page.viewed" },
				interval: "day",
				periods: 7,
			},
		},
		{
			path: "query/cohort",
			body: {
				from,
				to,
				definition: { op: "event", event: { name: "page.viewed" } },
			},
		},
		{
			path: "query/breakdown",
			body: { from, to, event: { name: "page.viewed" }, groupBy: ["plan"] },
		},
	];
}
function exactQuerySecurityTests() {
	test.each(queryInputs())(
		"requires a dashboard session for $path",
		async ({ path, body }) => {
			mocks.userId = undefined;
			expect((await manage("POST", path, body)).status).toBe(401);
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test.each(queryInputs())(
		"verifies project membership before reading history for $path",
		async ({ path, body }) => {
			mocks.project.mockResolvedValue(undefined);
			expect((await manage("POST", path, body)).status).toBe(404);
			expect(mocks.config).not.toHaveBeenCalled();
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test.each(queryInputs())(
		"rejects caller tenant and user claims in $path",
		async ({ path, body }) => {
			for (const claim of ["projectId", "organizationId", "userId"]) {
				expect(
					(await manage("POST", path, { ...body, [claim]: "forged" })).status,
				).toBe(400);
			}
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test.each(queryInputs())(
		"refuses silently partial history older than project retention for $path",
		async ({ path, body }) => {
			mocks.config.mockResolvedValue({ ...config, retentionDays: 1 });
			expect((await manage("POST", path, body)).status).toBe(400);
			expect(mocks.read).not.toHaveBeenCalled();
		},
	);
	test.each(queryInputs())(
		"valid read-only $path uses the authorized project without manager privilege",
		async ({ path, body }) => {
			mocks.membership.mockResolvedValue({
				role: "viewer",
				organization: { id: "org-fixture", status: "active" },
			});
			const response = await manage("POST", path, body);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ exact: true });
			expect(mocks.read).toHaveBeenCalledWith(
				expect.objectContaining({
					where: expect.objectContaining({
						projectId: "project-fixture",
						expiresAt: { gt: expect.any(Date) },
					}),
				}),
			);
			expect(mocks.membership).not.toHaveBeenCalled();
		},
	);
}

describe(
	"product analytics exact query tenant security",
	exactQuerySecurityTests,
);

function storedEvent(
	id: string,
	actorId: string | null,
	anonymousId: string,
	occurredAt = new Date(),
) {
	return {
		projectId: "project-fixture",
		eventId: id,
		name: "page.viewed",
		version: 1,
		occurredAt,
		receivedAt: occurredAt,
		expiresAt: new Date(occurredAt.getTime() + 30 * 86400000),
		anonymousId,
		actorId,
		source: "browser" as const,
		properties: { plan: "starter" },
		dimensions: { country: "DE" },
	};
}
function identityCountTests() {
	function rows() {
		const first = new Date(Date.UTC(2026, 10, 1, 10));
		const second = new Date(Date.UTC(2026, 10, 1, 11));
		return [
			storedEvent("one", null, "collision", first),
			storedEvent("two", null, "collision", first),
			storedEvent("three", "collision", "verified-session-one", first),
			storedEvent("four", "collision", "verified-session-two", first),
			storedEvent("five", null, "distinct-anonymous", second),
			{
				...storedEvent(
					"six",
					"verified-second",
					"verified-session-three",
					second,
				),
				dimensions: { country: "US" },
			},
		];
	}
	test("overview and hourly buckets distinguish unique anonymous from verified actors", async () => {
		mocks.read.mockResolvedValue(rows());
		const response = await manage("GET", "overview");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			events: 6,
			anonymousActors: 2,
			verifiedActors: 2,
			browserEvents: 6,
			serverEvents: 0,
			timeSeries: [
				{
					timestamp: "2026-11-01T10:00:00.000Z",
					events: 4,
					anonymousActors: 1,
					verifiedActors: 1,
				},
				{
					timestamp: "2026-11-01T11:00:00.000Z",
					events: 2,
					anonymousActors: 1,
					verifiedActors: 1,
				},
			],
		});
	});
	test("identified people group contexts separately from verified actors and $identify is excluded", async () => {
		const at = new Date(Date.UTC(2026, 10, 1, 10));
		mocks.read.mockResolvedValue([
			storedEvent("a", null, "ctx-1", at),
			storedEvent("b", null, "ctx-2", at),
			{ ...storedEvent("c", null, "ctx-2", at), name: "$identify" },
			storedEvent("d", "verified", "ctx-3", at),
			storedEvent("e", null, "ctx-4", at),
		]);
		mocks.aliases.mockResolvedValueOnce({
			rows: [
				{ anonymousHash: "ctx-1", personId: "person-1" },
				{ anonymousHash: "ctx-2", personId: "person-1" },
				{ anonymousHash: "ctx-3", personId: "person-2" },
			],
		});
		const response = await manage("GET", "overview");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			events: 4,
			anonymousActors: 1,
			identifiedActors: 1,
			verifiedActors: 1,
		});
		mocks.aliases.mockResolvedValueOnce({
			rows: [{ anonymousHash: "ctx-1", personId: "person-1" }],
		});
		const events = await manage("GET", "events");
		expect(await events.json()).toMatchObject({
			events: expect.arrayContaining([
				expect.objectContaining({
					eventId: "a",
					personId: "person-1",
					actorId: null,
				}),
				expect.objectContaining({ eventId: "e", personId: null }),
			]),
		});
	});
	test("dimension counts do not classify verified browser sessions as anonymous actors", async () => {
		mocks.read.mockResolvedValue(rows());
		const response = await manage("GET", "dimensions?dimension=country");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			dimension: "country",
			values: [
				{
					value: "DE",
					events: 5,
					anonymousActors: 2,
					identifiedActors: 0,
					verifiedActors: 1,
				},
				{
					value: "US",
					events: 1,
					anonymousActors: 0,
					identifiedActors: 0,
					verifiedActors: 1,
				},
			],
		});
	});
	test.each(["events", "realtime", "export"])(
		"serializes absent legacy actor identity as explicit null in %s",
		async (path) => {
			const { actorId: _actorId, ...legacy } = storedEvent(
				"legacy",
				null,
				"anonymous-session",
			);
			mocks.read.mockResolvedValue([legacy]);
			const response = await manage("GET", path);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				events: [
					expect.objectContaining({
						actorId: null,
						anonymousId: "anonymous-session",
					}),
				],
			});
		},
	);
	test("cohort namespaces anonymous and verified IDs so equal identifier bytes never merge", async () => {
		const input = queryInputs().find(({ path }) => path === "query/cohort")!;
		const occurredAt = new Date(Date.parse(input.body.from) + 3600000);
		mocks.read.mockResolvedValue([
			storedEvent("anonymous", null, "collision", occurredAt),
			storedEvent("verified", "collision", "browser-session", occurredAt),
		]);
		const response = await manage("POST", input.path, input.body);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			actors: 2,
			actorIds: expect.arrayContaining(["anon:collision", "actor:collision"]),
			exact: true,
		});
	});
	test("funnel cannot stitch anonymous and verified events merely because identifier bytes coincide", async () => {
		const input = queryInputs().find(({ path }) => path === "query/funnel")!;
		const occurredAt = new Date(Date.parse(input.body.from) + 3600000);
		mocks.read.mockResolvedValue([
			{
				...storedEvent("anonymous", null, "collision", occurredAt),
				name: "signup",
			},
			{
				...storedEvent(
					"verified",
					"collision",
					"browser-session",
					new Date(occurredAt.getTime() + 1000),
				),
				name: "purchase",
			},
		]);
		const response = await manage("POST", input.path, {
			...input.body,
			steps: [{ name: "signup" }, { name: "purchase" }],
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			steps: [
				{ name: "signup", actors: 1 },
				{ name: "purchase", actors: 0 },
			],
			exact: true,
		});
	});
}

describe(
	"product analytics verified identity count separation",
	identityCountTests,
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
