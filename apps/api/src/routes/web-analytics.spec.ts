import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { webAnalyticsRoutes } from "./web-analytics.js";

import type { ServerTypes } from "@/vars.js";

const SITE = `wa_${"d".repeat(32)}`;

const mocks = vi.hoisted(() => ({
	userId: "member" as string | undefined,
	managers: new Set<string>(["admin"]),
	members: new Set<string>(["member", "admin"]),
	findSite: vi.fn(),
	save: vi.fn(),
	remove: vi.fn(),
	summary: vi.fn(),
	breakdown: vi.fn(),
}));

vi.mock("@/lib/project-access.js", () => ({
	verifyProjectAccess: vi.fn(async (userId: string, projectId: string) => {
		if (!mocks.members.has(userId) || projectId !== "project-1") {
			throw new HTTPException(404, { message: "Project not found" });
		}
		return {
			id: projectId,
			organizationId: "org-1",
			requestLogs: "full",
		};
	}),
}));
vi.mock("@/middleware/organization-role.js", () => ({
	assertOrganizationManager: vi.fn(async (userId: string) => {
		if (!mocks.managers.has(userId)) {
			throw new HTTPException(403, { message: "Forbidden" });
		}
	}),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			webAnalyticsSite: { findFirst: mocks.findSite },
			organization: {
				findFirst: vi.fn(async () => ({ plan: "free", logRetentionDays: 3 })),
			},
		},
	},
}));
vi.mock("@meetploy/tools/web-analytics", () => ({
	WEB_ANALYTICS_DIMENSIONS: ["path", "entry", "referrer", "device", "browser"],
	saveWebAnalyticsSite: mocks.save,
	deleteWebAnalyticsData: mocks.remove,
	webAnalyticsSummary: mocks.summary,
	webAnalyticsBreakdown: mocks.breakdown,
}));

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
	app.route("/projects", webAnalyticsRoutes);
	app.onError((error, c) =>
		error instanceof HTTPException
			? c.json({ message: error.message }, error.status)
			: c.json({ message: "error" }, 500),
	);
	return app;
}

function request(path: string, init?: RequestInit) {
	return app().request(`/projects/project-1/web-analytics${path}`, {
		...init,
		headers: { "Content-Type": "application/json" },
	});
}

const emptySummary = {
	pageviews: 0,
	visitors: 0,
	sessions: 0,
	bounces: 0,
	bounceRate: null,
	pagesPerSession: null,
	avgSessionDurationMs: null,
	series: [],
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.userId = "member";
	mocks.findSite.mockResolvedValue({
		enabled: true,
		autoInject: true,
		siteToken: SITE,
	});
	mocks.save.mockImplementation(
		async (_id: string, input: { enabled: boolean; autoInject: boolean }) => ({
			...input,
			siteToken: SITE,
		}),
	);
	mocks.summary.mockResolvedValue(emptySummary);
	mocks.breakdown.mockResolvedValue([]);
});

describe("web analytics routes", () => {
	test("requires a signed-in project member", async () => {
		mocks.userId = undefined;
		expect((await request("/config")).status).toBe(401);
		mocks.userId = "stranger";
		expect((await request("/summary")).status).toBe(404);
		expect(mocks.summary).not.toHaveBeenCalled();
	});

	test("reports disabled defaults for projects that never enabled it", async () => {
		mocks.findSite.mockResolvedValue(undefined);
		const response = await request("/config");
		expect(await response.json()).toEqual({
			enabled: false,
			autoInject: true,
			siteToken: null,
			snippet: null,
		});
	});

	test("shows members the manual snippet", async () => {
		const response = await request("/config");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toMatchObject({
			enabled: true,
			snippet: `<script defer src="/_ploy/insights/script.js" data-ploy-site="${SITE}"></script>`,
		});
	});

	test("only owners and admins change settings", async () => {
		const body = JSON.stringify({ enabled: true, autoInject: false });
		expect((await request("/config", { method: "PUT", body })).status).toBe(
			403,
		);
		expect(mocks.save).not.toHaveBeenCalled();
		mocks.userId = "admin";
		const response = await request("/config", { method: "PUT", body });
		expect(response.status).toBe(200);
		expect(mocks.save).toHaveBeenCalledWith("project-1", {
			enabled: true,
			autoInject: false,
		});
	});

	test("rejects unknown settings fields", async () => {
		mocks.userId = "admin";
		const response = await request("/config", {
			method: "PUT",
			body: JSON.stringify({
				enabled: true,
				autoInject: true,
				siteToken: SITE,
			}),
		});
		expect(response.status).toBe(400);
		expect(mocks.save).not.toHaveBeenCalled();
	});

	test("deleting data needs an admin and typed confirmation", async () => {
		const confirmed = JSON.stringify({ confirmation: "DELETE" });
		expect(
			(await request("/data", { method: "DELETE", body: confirmed })).status,
		).toBe(403);
		mocks.userId = "admin";
		expect(
			(
				await request("/data", {
					method: "DELETE",
					body: JSON.stringify({ confirmation: "delete" }),
				})
			).status,
		).toBe(400);
		expect(mocks.remove).not.toHaveBeenCalled();
		expect(
			(await request("/data", { method: "DELETE", body: confirmed })).status,
		).toBe(200);
		expect(mocks.remove).toHaveBeenCalledWith("project-1");
	});

	test("bounds report ranges and picks the bucket size", async () => {
		const day = await request("/summary?timeRange=24h");
		expect(await day.json()).toMatchObject({ bucket: "hour" });
		const week = await request("/summary?timeRange=7d");
		expect(await week.json()).toMatchObject({ bucket: "day" });
		const tooLong = await request(
			"/summary?start=2026-01-01T00:00:00Z&end=2026-06-01T00:00:00Z",
		);
		expect(tooLong.status).toBe(400);
		const reversed = await request(
			"/summary?start=2026-02-01T00:00:00Z&end=2026-01-01T00:00:00Z",
		);
		expect(reversed.status).toBe(400);
		expect(mocks.summary).toHaveBeenCalledTimes(2);
		const notBefore = (mocks.summary.mock.calls[0][1] as { notBefore: Date })
			.notBefore;
		expect(Date.now() - notBefore.getTime()).toBeGreaterThanOrEqual(
			3 * 24 * 60 * 60 * 1000 - 5000,
		);
		expect(Date.now() - notBefore.getTime()).toBeLessThan(
			3 * 24 * 60 * 60 * 1000 + 5000,
		);
	});

	test("validates breakdown dimensions and limits", async () => {
		expect((await request("/breakdown?dimension=ip")).status).toBe(400);
		expect((await request("/breakdown?dimension=path&limit=500")).status).toBe(
			400,
		);
		const response = await request("/breakdown?dimension=referrer&limit=5");
		expect(await response.json()).toEqual({ dimension: "referrer", rows: [] });
		expect(mocks.breakdown).toHaveBeenCalledWith(
			"project-1",
			expect.objectContaining({ bucket: "hour", notBefore: expect.any(Date) }),
			"referrer",
			5,
		);
	});
});
