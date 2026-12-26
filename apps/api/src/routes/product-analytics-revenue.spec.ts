import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { productAnalyticsRevenueRoutes } from "./product-analytics-revenue.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	manager: vi.fn(),
	read: vi.fn(),
	remove: vi.fn(),
	rate: vi.fn(),
}));
vi.mock("../services/product-analytics.js", () => ({
	analyticsRateLimit: mocks.rate,
}));
vi.mock("@meetploy/tools/product-analytics-deletion", () => ({
	MAX_BULK_DELETE: 50000,
	deleteAnalyticsEvents: mocks.remove,
}));
vi.mock("../lib/project-access.js", () => ({
	verifyProjectAccess: mocks.access,
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.manager,
}));
vi.mock("@meetploy/tools/product-analytics-revenue", () => ({
	readRevenueEvents: mocks.read,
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
	return app;
}
const prefix = "/projects/project-one/product-analytics/revenue";
beforeEach(() => {
	vi.resetAllMocks();
	mocks.access.mockResolvedValue({
		organizationId: "org-one",
		requestLogs: "full",
	});
	mocks.manager.mockResolvedValue({});
	mocks.read.mockResolvedValue([]);
	mocks.remove.mockResolvedValue({ deleted: 1, deletedPeople: 0 });
	mocks.rate.mockResolvedValue(undefined);
});
function remove(path: string, body: unknown) {
	return app().request(path, {
		method: "DELETE",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}
const bulk = {
	confirmation: "DELETE",
	start: "2026-11-01T00:00:00.000Z",
	end: "2026-11-02T00:00:00.000Z",
	currency: "EUR",
	expectedCount: 2,
};
describe("revenue event deletion", () => {
	test.each([
		[`${prefix}/events/fact-1`, { confirmation: "DELETE" }],
		[`${prefix}/events`, bulk],
	])("%s is refused for members and viewers", async (path, body) => {
		mocks.manager.mockRejectedValue(new HTTPException(403));
		expect((await remove(path, body)).status).toBe(403);
		expect(mocks.manager).toHaveBeenCalledWith("member", "org-one");
		expect(mocks.remove).not.toHaveBeenCalled();
	});
	test("unauthenticated and foreign-project deletion fail closed", async () => {
		const unauthenticated = await app(false).request(
			`${prefix}/events/fact-1`,
			{
				method: "DELETE",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ confirmation: "DELETE" }),
			},
		);
		expect(unauthenticated.status).toBe(401);
		mocks.access.mockRejectedValue(new HTTPException(404));
		expect((await remove(`${prefix}/events`, bulk)).status).toBe(404);
		expect(mocks.manager).not.toHaveBeenCalled();
		expect(mocks.remove).not.toHaveBeenCalled();
	});
	test("requires DELETE confirmation and an exact count", async () => {
		const { expectedCount: _count, ...uncounted } = bulk;
		for (const [path, body] of [
			[`${prefix}/events/fact-1`, { confirmation: "yes" }],
			[`${prefix}/events`, { ...bulk, confirmation: "delete" }],
			[`${prefix}/events`, uncounted],
			[`${prefix}/events`, { ...bulk, currency: "EURO" }],
		] as const) {
			expect((await remove(path, body)).status).toBe(400);
		}
		expect(mocks.remove).not.toHaveBeenCalled();
	});
	test("owners delete one revenue event or the listed filter with their user ID", async () => {
		const one = await remove(`${prefix}/events/fact-1`, {
			confirmation: "DELETE",
		});
		expect(one.status).toBe(200);
		expect(await one.json()).toEqual({ success: true, deleted: 1 });
		expect(mocks.remove).toHaveBeenCalledWith("project-one", "member", {
			eventId: "fact-1",
			revenue: true,
		});
		expect((await remove(`${prefix}/events`, bulk)).status).toBe(200);
		expect(mocks.remove).toHaveBeenLastCalledWith("project-one", "member", {
			start: bulk.start,
			end: bulk.end,
			currency: "EUR",
			expectedCount: 2,
			revenue: true,
		});
		expect(mocks.rate).toHaveBeenCalledWith("erase:project-one", 30);
	});
});
describe("revenue reads", () => {
	test("unauthenticated reads fail closed", async () => {
		expect((await app(false).request(`${prefix}/overview`)).status).toBe(401);
		expect(mocks.read).not.toHaveBeenCalled();
	});
	test("project membership check runs before every read", async () => {
		mocks.access.mockRejectedValue(new HTTPException(404));
		for (const route of ["overview", "events"]) {
			expect((await app().request(`${prefix}/${route}`)).status).toBe(404);
		}
		expect(mocks.read).not.toHaveBeenCalled();
	});
	test("the signed bridge is gone", async () => {
		expect((await app().request(`${prefix}/sources`)).status).toBe(404);
		const listed = await app().request(`${prefix}/overview`);
		expect(listed.status).toBe(200);
		expect(listed.headers.get("Cache-Control")).toBe("no-store");
	});
});
