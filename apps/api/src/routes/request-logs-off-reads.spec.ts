import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	AnalyticsDimension,
	closeDatabase,
	db,
	eq,
	OrganizationRole,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { createMcpTools } from "@meetploy/mcp";
import { fullHour } from "@meetploy/shared";

import { analyticsRoutes } from "./analytics.js";
import { deployments } from "./deployments.js";
import { orgAnalyticsRoutes } from "./org-analytics.js";
import { productAnalyticsRevenueRoutes } from "./product-analytics-revenue.js";
import { productAnalyticsRoutes } from "./product-analytics.js";
import { projectErrorsRoutes } from "./project-errors.js";
import { projects } from "./projects.js";
import { webAnalyticsRoutes } from "./web-analytics.js";

import type { ServerTypes } from "@/vars.js";

const HOUR_MS = 3_600_000;
const userId = randomUUID();
const mixed = randomUUID();
const allOff = randomUUID();
const off = randomUUID();
const full = randomUUID();
const alone = randomUUID();
const hour = new Date(fullHour(Date.now()).getTime() - 2 * HOUR_MS);

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
for (const routes of [
	projects,
	analyticsRoutes,
	projectErrorsRoutes,
	webAnalyticsRoutes,
	productAnalyticsRoutes,
	productAnalyticsRevenueRoutes,
]) {
	app.route("/projects", routes);
}
app.route("/orgs", orgAnalyticsRoutes);
app.route("/deployments", deployments);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

type Body = Record<string, never> & {
	requestLogs: string;
	summary: Record<string, unknown> & { causes: Record<string, unknown> };
	data: { timestamp: string; value: number }[];
	timeseries: Record<string, unknown>[];
	projects: {
		id: string;
		requestLogs: string;
		summary: Record<string, unknown>;
		series: Record<string, number[]>;
	}[];
};

async function get(path: string): Promise<Body> {
	const response = await app.request(path);
	expect([path, response.status]).toEqual([path, 200]);
	return (await response.json()) as Body;
}

const mcp = createMcpTools({
	userId,
	organizationIds: [mixed, allOff],
	db,
});

/**
 * The same traffic for each project: 6 requests, of which 3 failed. With
 * `counted`, request logs were turned off after the first one.
 */
async function traffic(projectId: string, counted: boolean) {
	await db.insert(tables.projectAnalyticsHourly).values({
		projectId,
		deploymentId: projectId,
		periodStart: hour,
		uniqueVisitors: 2,
		pageviews: 2,
		liveLogErrors: 1,
		failedApplication: 1,
		processedAt: new Date(),
		...(counted
			? {
					totalRequests: 1,
					errors: 2,
					totalRequestSize: 10,
					totalResponseSize: 100,
					timedRequests: 1,
					sumWallTime: 1000,
					sumCpuTime: 2,
					failedRequests: 1,
				}
			: {
					totalRequests: 6,
					errors: 4,
					totalRequestSize: 100,
					totalResponseSize: 1000,
					timedRequests: 6,
					sumWallTime: 60,
					sumCpuTime: 12,
					failedRequests: 3,
					failedException: 1,
					failedPlatform: 1,
				}),
	});
	for (const [dimension, key] of [
		[AnalyticsDimension.PATH, "/secret"],
		[AnalyticsDimension.ORIGIN, "https://referrer.example.com"],
	] as const) {
		await db.insert(tables.analyticsBreakdown).values({
			deploymentId: projectId,
			periodStart: hour,
			dimension,
			key,
			count: 6,
		});
	}
	await db.insert(tables.requestLog).values({
		deploymentId: projectId,
		method: "GET",
		path: "/secret",
		url: "https://app.example.com/secret",
		headers: {},
		statusCode: 500,
		outcome: "ok",
		wallTime: counted ? 1000 : 10,
		timestamp: new Date(hour.getTime() + 60_000),
	});
	if (!counted) {
		return;
	}
	const counter = {
		deploymentId: projectId,
		periodStart: hour,
		kind: "request" as const,
		requests: 4n,
		cpuTimeNs: 8_000_000n,
		requestBytes: 80n,
		responseBytes: 800n,
		informationalResponses: 0n,
		successResponses: 2n,
		redirectResponses: 0n,
		clientErrorResponses: 1n,
		serverErrorResponses: 1n,
		otherResponses: 0n,
		applicationExceptionFailures: 1n,
	};
	await db.insert(tables.requestCounterHourly).values([
		counter,
		{
			...counter,
			kind: "cron" as const,
			requests: 1n,
			cpuTimeNs: 2_000_000n,
			requestBytes: 10n,
			responseBytes: 100n,
			successResponses: 0n,
			clientErrorResponses: 0n,
			serverErrorResponses: 1n,
			applicationExceptionFailures: 0n,
			platformDependencyFailures: 1n,
		},
		// Outside of the time range.
		{ ...counter, periodStart: new Date(hour.getTime() - 48 * HOUR_MS) },
	]);
}

beforeAll(async () => {
	await db
		.insert(tables.user)
		.values({ id: userId, email: `${userId}@example.test` });
	for (const id of [mixed, allOff]) {
		await db.insert(tables.organization).values({ id, name: "Fixture" });
		await db.insert(tables.userOrganization).values({
			userId,
			organizationId: id,
			role: OrganizationRole.OWNER,
		});
	}
	for (const [id, organizationId] of [
		[off, mixed],
		[full, mixed],
		[alone, allOff],
	]) {
		await db.insert(tables.project).values({
			id,
			name: id === full ? "full" : "off",
			organizationId,
			deploymentUrl: id,
			requestLogs: id === full ? RequestLogs.FULL : RequestLogs.OFF,
		});
		await db
			.insert(tables.deployment)
			.values({ id, projectId: id, commitSha: "commit", url: id });
		await db
			.update(tables.project)
			.set({ latestDeploymentId: id })
			.where(eq(tables.project.id, id));
		await traffic(id, id !== full);
	}
});

afterAll(async () => {
	for (const id of [off, full, alone]) {
		await db
			.delete(tables.projectAnalyticsHourly)
			.where(eq(tables.projectAnalyticsHourly.projectId, id));
		await db
			.delete(tables.requestLog)
			.where(eq(tables.requestLog.deploymentId, id));
		await db
			.delete(tables.analyticsBreakdown)
			.where(eq(tables.analyticsBreakdown.deploymentId, id));
		await db.delete(tables.project).where(eq(tables.project.id, id));
	}
	for (const id of [mixed, allOff]) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
	await closeDatabase();
});

const KNOWN = {
	totalRequests: 6,
	errors: 4,
	totalBandwidth: "1100",
	totalRequestBytes: "100",
	totalResponseBytes: "1000",
	avgCpuTime: 2,
	totalCpuTime: 12,
};
const LOGGED = {
	uniqueVisitors: 2,
	pageviews: 2,
	avgResponseTime: 10,
	totalWallTime: 60,
};
const UNKNOWN = {
	uniqueVisitors: null,
	pageviews: null,
	avgResponseTime: null,
	totalWallTime: null,
};

describe("a project with request logs off", () => {
	it("has the same sums as with full logs, and null for the rest", async () => {
		expect(await get(`/projects/${full}/analytics/summary`)).toEqual({
			requestLogs: "full",
			summary: { ...KNOWN, ...LOGGED },
		});
		expect(await get(`/projects/${off}/analytics/summary`)).toEqual({
			requestLogs: "off",
			summary: { ...KNOWN, ...UNKNOWN },
		});
	});

	it.each(["requests", "errors", "bandwidth", "cpuTime"])(
		"has the same chart of %s",
		async (metric) => {
			const path = `analytics/timeseries?metric=${metric}`;
			const expected = await get(`/projects/${full}/${path}`);
			expect(expected.data.some((point) => point.value > 0)).toBe(true);
			expect(await get(`/projects/${off}/${path}`)).toEqual({
				requestLogs: "off",
				data: expected.data,
			});
		},
	);

	it.each(["visitors", "pageviews", "responseTime"])(
		"has no chart of %s instead of one with zeros",
		async (metric) => {
			const path = `analytics/timeseries?metric=${metric}`;
			expect((await get(`/projects/${full}/${path}`)).data).toHaveLength(25);
			expect(await get(`/projects/${off}/${path}`)).toEqual({
				requestLogs: "off",
				data: [],
			});
		},
	);

	it("shows no path, origin or single request, also not an old one", async () => {
		const lists = [
			["analytics/top-paths", { paths: [] }],
			["analytics/top-origins", { origins: [] }],
			["errors/recent", { failures: [] }],
			["request-logs", { logs: [], total: null, limit: 100 }],
		] as const;
		for (const [path, empty] of lists) {
			const shown = await get(`/projects/${full}/${path}`);
			expect(JSON.stringify(shown)).toMatch(/secret|referrer/);
			expect(await get(`/projects/${off}/${path}`)).toEqual({
				requestLogs: "off",
				...empty,
			});
		}
		expect(
			JSON.stringify(await get(`/deployments/${full}/request-logs`)),
		).toContain("secret");
		expect(await get(`/deployments/${off}/request-logs`)).toEqual({
			requestLogs: "off",
			logs: [],
			total: null,
			limit: 20,
		});
	});

	it("knows only the class of a status code", async () => {
		expect(await get(`/projects/${off}/analytics/status-codes`)).toEqual({
			requestLogs: "off",
			statusCodes: [
				{ statusCode: "2xx", count: 2 },
				{ statusCode: "4xx", count: 1 },
				{ statusCode: "5xx", count: 2 },
			],
		});
	});

	it("counts failures, and says which causes are not known", async () => {
		const causes = { exception: 1, application: 1, platform: 1 };
		const zero = { limit: 0, unknown: 0 };
		const fullErrors = await get(`/projects/${full}/errors`);
		expect(fullErrors.summary).toEqual({
			totalRequests: 6,
			failedRequests: 3,
			failureRate: 0.5,
			causes: { ...causes, ...zero, cpuLimit: 0, memoryLimit: 0, timeout: 0 },
		});
		const unknown = { cpuLimit: null, memoryLimit: null, timeout: null };
		const offErrors = await get(`/projects/${off}/errors`);
		expect(offErrors.requestLogs).toBe("off");
		expect(offErrors.summary).toEqual({
			totalRequests: 6,
			failedRequests: 3,
			failureRate: 0.5,
			causes: { ...causes, ...zero, ...unknown },
		});
		expect(
			offErrors.timeseries.find(
				(point) => point.timestamp === hour.toISOString(),
			),
		).toMatchObject({ failedRequests: 3, ...causes, ...unknown });
	});

	it.each([
		"web-analytics/summary",
		"web-analytics/breakdown?dimension=path",
		"product-analytics/events",
		"product-analytics/realtime",
		"product-analytics/export",
		"product-analytics/catalog",
		"product-analytics/overview",
		"product-analytics/dimensions?dimension=country",
		"product-analytics/journey?personId=" + "a".repeat(64),
		"product-analytics/visits",
		"product-analytics/revenue/overview",
	])("says so where visits were shown: %s", async (path) => {
		const shown = await app.request(`/projects/${full}/${path}`);
		expect(shown.status).not.toBe(409);
		expect(shown.status).not.toBe(400);
		const response = await app.request(`/projects/${off}/${path}`);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			message: expect.stringContaining("Request logs are off"),
		});
	});

	it("says so where people were searched", async () => {
		const response = await app.request(
			`/projects/${off}/product-analytics/people/search`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			},
		);
		expect(response.status).toBe(409);
	});
});

describe("an organization", () => {
	const without = { projectsWithoutRequestLogs: [{ id: off, name: "off" }] };

	it("adds up all projects and names those with less data", async () => {
		expect(await get(`/orgs/${mixed}/analytics/summary`)).toEqual({
			requestLogs: "full",
			...without,
			summary: {
				...LOGGED,
				totalRequests: 12,
				errors: 8,
				totalBandwidth: "2200",
				totalRequestBytes: "200",
				totalResponseBytes: "2000",
				avgCpuTime: 2,
				totalCpuTime: 24,
			},
		});
		for (const [metric, value] of [
			["visitors", 2],
			["pageviews", 2],
			["responseTime", 10],
			["requests", 12],
		] as const) {
			const { data } = await get(
				`/orgs/${mixed}/analytics/timeseries?metric=${metric}`,
			);
			expect(Math.max(...data.map((point) => point.value))).toBe(value);
		}
	});

	it("says off if it is off for all of its projects", async () => {
		expect(await get(`/orgs/${allOff}/analytics/summary`)).toMatchObject({
			requestLogs: "off",
			summary: { ...KNOWN, ...UNKNOWN },
		});
		expect(
			await get(`/orgs/${allOff}/analytics/timeseries?metric=visitors`),
		).toMatchObject({ requestLogs: "off", data: [] });
	});

	it("leaves old paths and origins of such a project out", async () => {
		for (const [path, name, key] of [
			["top-paths", "paths", { path: "/secret" }],
			["top-origins", "origins", { origin: "https://referrer.example.com" }],
		] as const) {
			expect(await get(`/orgs/${mixed}/analytics/${path}`)).toEqual({
				requestLogs: "full",
				...without,
				[name]: [{ ...key, count: 6 }],
			});
		}
	});

	it("compares its projects", async () => {
		const body = await get(`/orgs/${mixed}/analytics/projects`);
		const [ofFull, ofOff] = [full, off].map((id) =>
			body.projects.find((project) => project.id === id),
		);
		expect(ofFull?.summary).toEqual({ ...KNOWN, ...LOGGED });
		expect(ofOff).toMatchObject({
			requestLogs: "off",
			summary: { ...KNOWN, ...UNKNOWN },
			series: { responseTime: [] },
		});
		expect(ofOff?.series.requests).toEqual(ofFull?.series.requests);
	});
});

describe("the MCP tools and the agent", () => {
	it("say that request logs are off", async () => {
		const input = { projectId: off, timeRange: "24h", limit: 20 } as const;
		expect(await mcp.getRequestLogs(input)).toEqual({
			projectId: off,
			timeRange: "24h",
			logs: [],
			total: null,
			message: expect.stringContaining("Request logs are off"),
		});
		expect(
			(await mcp.getRequestLogs({ ...input, projectId: full })).total,
		).toBe(1);
	});

	it("count the requests and name the projects", async () => {
		const requests = async (organizationId: string, projectId?: string) =>
			(await mcp.getAnalytics({ organizationId, projectId, timeRange: "24h" }))
				.requests;
		expect(await requests(mixed, full)).toEqual({
			total: 1,
			averageLatency: 10,
			errorRate: 100,
		});
		// One old row, and the counted ones.
		expect(await requests(allOff)).toEqual({
			total: 6,
			averageLatency: null,
			errorRate: 67,
			requestLogsOff: {
				projects: [{ id: alone, name: "off" }],
				message: expect.stringContaining("Request logs are off"),
			},
		});
		expect(await requests(mixed)).toMatchObject({
			total: 7,
			averageLatency: 10,
			requestLogsOff: { projects: [{ id: off, name: "off" }] },
		});
	});
});
