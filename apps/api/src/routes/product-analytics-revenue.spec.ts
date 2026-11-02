import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, test, vi } from "vitest";

import {
	productAnalyticsRevenueIngest,
	productAnalyticsRevenueRoutes,
} from "./product-analytics-revenue.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	manager: vi.fn(),
	create: vi.fn(),
	change: vi.fn(),
	ingest: vi.fn(),
	sources: vi.fn(),
	read: vi.fn(),
}));
vi.mock("../lib/project-access.js", () => ({
	verifyProjectAccess: mocks.access,
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.manager,
}));
vi.mock("@meetploy/db", () => ({
	db: { query: { productAnalyticsRevenueSource: { findMany: mocks.sources } } },
}));
vi.mock("@meetploy/tools/product-analytics-revenue", () => ({
	MAX_REVENUE_BYTES: 4096,
	createRevenueSource: mocks.create,
	changeRevenueSource: mocks.change,
	ingestRevenueFact: mocks.ingest,
	readRevenueFacts: mocks.read,
	summarizeRevenue: () => [],
}));
function app(authenticated = true) {
	const app = new OpenAPIHono<ServerTypes>();
	if (authenticated) {
		app.use("*", async (c, next) => {
			const now = new Date();
			c.set("user", {
				id: "member",
				name: "Fixture",
				email: "synthetic@example.test",
				emailVerified: true,
				createdAt: now,
				updatedAt: now,
				image: null,
			});
			await next();
		});
	}
	app.route("/projects", productAnalyticsRevenueRoutes);
	app.route("/product-analytics/revenue", productAnalyticsRevenueIngest);
	return app;
}
const prefix = "/projects/project-one/product-analytics/revenue";
function post(path: string, body: unknown) {
	return app().request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.access.mockResolvedValue({ organizationId: "org-one" });
	mocks.manager.mockResolvedValue({});
	mocks.change.mockResolvedValue({ success: true });
	mocks.create.mockResolvedValue({
		id: "source",
		name: "Fixture",
		createdAt: new Date(),
		signingSecret: "one-time",
	});
	mocks.sources.mockResolvedValue([]);
	mocks.read.mockResolvedValue([]);
	mocks.ingest.mockResolvedValue({ accepted: true, duplicate: false });
});
describe("revenue tenant authorization and destructive confirmation", () => {
	test("unauthenticated management access fails closed", async () => {
		expect((await app(false).request(`${prefix}/sources`)).status).toBe(401);
		expect(mocks.sources).not.toHaveBeenCalled();
	});
	test("project membership check runs before every read", async () => {
		mocks.access.mockRejectedValue(new HTTPException(404));
		for (const route of ["overview", "events", "sources"]) {
			expect((await app().request(`${prefix}/${route}`)).status).toBe(404);
		}
		expect(mocks.read).not.toHaveBeenCalled();
		expect(mocks.sources).not.toHaveBeenCalled();
	});
	test("source creation requires explicit lawful server facts acknowledgement", async () => {
		expect((await post(`${prefix}/sources`, { name: "Fixture" })).status).toBe(
			400,
		);
		expect(
			(
				await post(`${prefix}/sources`, {
					name: "Fixture",
					lawfulBasisAcknowledged: false,
				})
			).status,
		).toBe(400);
		expect(mocks.create).not.toHaveBeenCalled();
	});
	test("member cannot create source", async () => {
		mocks.manager.mockRejectedValue(new HTTPException(403));
		expect(
			(
				await post(`${prefix}/sources`, {
					name: "Fixture",
					lawfulBasisAcknowledged: true,
				})
			).status,
		).toBe(403);
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.manager).toHaveBeenCalledWith("member", "org-one");
	});
	test.each(["rotate", "revoke", "delete"])(
		"%s requires DELETE and server manager role",
		async (action) => {
			const path = `${prefix}/sources/source/${action}`;
			expect((await post(path, { confirmation: "yes" })).status).toBe(400);
			expect(mocks.change).not.toHaveBeenCalled();
			mocks.manager.mockRejectedValue(new HTTPException(403));
			expect((await post(path, { confirmation: "DELETE" })).status).toBe(403);
			expect(mocks.change).not.toHaveBeenCalled();
			mocks.manager.mockResolvedValue({});
			expect((await post(path, { confirmation: "DELETE" })).status).toBe(200);
			expect(mocks.change).toHaveBeenCalledWith(
				"project-one",
				"source",
				action,
			);
		},
	);
	test("manager receives secret only from create, sources query excludes credentials", async () => {
		const response = await post(`${prefix}/sources`, {
			name: "Fixture",
			lawfulBasisAcknowledged: true,
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ signingSecret: "one-time" });
		const listed = await app().request(`${prefix}/sources`);
		expect(listed.headers.get("Cache-Control")).toBe("no-store");
		expect(mocks.sources.mock.calls[0][0].columns).not.toHaveProperty(
			"signingSecret",
		);
	});
});
describe("revenue public bridge boundary", () => {
	test("publish/server ingestion key never grants authoritative revenue", async () => {
		const response = await app(false).request(
			"/product-analytics/revenue/ingest",
			{
				method: "POST",
				headers: {
					Authorization: "Bearer pa_srv_fixture",
					"Content-Type": "application/json",
				},
				body: "{}",
			},
		);
		expect(response.status).toBe(401);
		expect(mocks.ingest).not.toHaveBeenCalled();
	});
	test("preserves exact raw body for HMAC authentication before parsing", async () => {
		const raw = ' { "kind": "purchase" } ';
		const response = await app(false).request(
			"/product-analytics/revenue/ingest",
			{
				method: "POST",
				headers: {
					"X-Ploy-Revenue-Source": "source",
					"X-Ploy-Revenue-Timestamp": "1234567890",
					"X-Ploy-Revenue-Signature": "abc",
				},
				body: raw,
			},
		);
		expect(response.status).toBe(202);
		expect(mocks.ingest).toHaveBeenCalledWith(
			"source",
			"1234567890",
			"abc",
			raw,
		);
	});
	test("size admission rejects oversize raw body", async () => {
		const response = await app(false).request(
			"/product-analytics/revenue/ingest",
			{
				method: "POST",
				headers: { "X-Ploy-Revenue-Source": "source" },
				body: "x".repeat(4097),
			},
		);
		expect(response.status).toBe(413);
		expect(mocks.ingest).not.toHaveBeenCalled();
	});
});
